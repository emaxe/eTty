import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const BASE = ['config.json', 'themes']
const SSH = ['ssh-connections.json', 'imported-keys']
const ID = /^snapshot-[a-zA-Z0-9]{6}$/

export async function atomicWrite(file, text) {
  const staged = file + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(staged, text, { mode: 0o600, flag: 'wx' })
    await rename(staged, file)
  } finally {
    await rm(staged, { force: true }).catch(() => {})
  }
}

async function stat(file) {
  try { return await lstat(file) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Both import and undo use the same journal. Only fixed, app-owned paths are
// restored. The on-disk marker lets startup recover after an interrupted write.
export function createImportJournal(configDir) {
  const base = join(configDir, 'import-rollback')
  const stateFile = join(base, 'state.json')
  const relevant = ssh => ssh ? [...BASE, ...SSH] : BASE
  let queue = Promise.resolve()
  const serial = operation => {
    const job = queue.then(operation)
    queue = job.catch(() => {})
    return job
  }
  const read = async () => {
    let raw
    try { raw = JSON.parse(await readFile(stateFile, 'utf8')) } catch (e) {
      if (e.code === 'ENOENT') return { last: null, pending: null }
      throw e
    }
    for (const x of [raw.last, raw.pending]) {
      if (x !== null && (!x || !ID.test(x.id) || typeof x.ssh !== 'boolean' || !Array.isArray(x.present) ||
        x.present.some(name => !relevant(x.ssh).includes(name)))) throw new Error('Некорректный журнал импорта')
    }
    return raw
  }
  const save = state => atomicWrite(stateFile, JSON.stringify(state))
  const remove = item => item && rm(join(base, item.id), { recursive: true, force: true }).catch(() => {})
  const snapshot = async ssh => {
    await mkdir(base, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(base, 'snapshot-'))
    const item = { id: dir.split(/[\\/]/).at(-1), ssh, present: [], date: new Date().toISOString() }
    try {
      for (const name of relevant(ssh)) {
        const source = join(configDir, name)
        const info = await stat(source)
        if (!info) continue
        if (!info.isDirectory() && !info.isFile()) throw new Error('Нельзя сохранить нестандартный путь настроек: ' + name)
        await cp(source, join(dir, name), { recursive: info.isDirectory(), verbatimSymlinks: true })
        item.present.push(name)
      }
      return item
    } catch (e) { await remove(item); throw e }
  }
  const restore = async item => {
    const tmp = await mkdtemp(join(base, 'restore-'))
    try {
      // Prepare every original before touching the live tree. Keep the journal
      // snapshot intact so a crash mid-restore can be replayed at startup.
      for (const name of item.present) await cp(join(base, item.id, name), join(tmp, name), { recursive: true, verbatimSymlinks: true })
      for (const name of relevant(item.ssh)) {
        const dest = join(configDir, name)
        await rm(dest, { recursive: true, force: true })
        if (item.present.includes(name)) await rename(join(tmp, name), dest)
      }
    } finally { await rm(tmp, { recursive: true, force: true }).catch(() => {}) }
  }
  const recover = async () => {
    const state = await read()
    if (state.pending) {
      await restore(state.pending)
      await save({ last: state.last, pending: null })
      await remove(state.pending)
    }
    return { last: state.last, pending: null }
  }
  const perform = async (ssh, work, undo = false) => {
    const state = await recover()
    if (undo && !state.last) throw new Error('Нет импорта для отката')
    const current = await snapshot(undo ? state.last.ssh : !!ssh)
    try { await save({ last: state.last, pending: current }) } catch (e) { await remove(current); throw e }
    try {
      const outcome = await work(state.last)
      await save({ last: undo ? null : current, pending: null })
      await remove(state.last)
      if (undo) await remove(current)
      return outcome
    } catch (error) {
      try { await recover() } catch (restoreError) {
        throw new AggregateError([error, restoreError], 'Не удалось завершить откат. Снимок сохранён; перезапусти eTty для повторного восстановления.')
      }
      throw error
    }
  }
  return {
    recover: () => serial(recover),
    run: (ssh, work) => serial(() => perform(ssh, work)),
    undo: () => serial(() => perform(false, async last => { await restore(last); return { ssh: last.ssh } }, true)),
    last: () => serial(async () => {
      const { last } = await recover()
      return last ? { date: last.date, ssh: last.ssh } : null
    }),
  }
}
