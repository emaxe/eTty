import { cp, link, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const BASE = ['config.json', 'themes']
const SSH = ['ssh-connections.json', 'imported-keys']
const ID = /^snapshot-[a-zA-Z0-9]{6}$/
const HASH = /^[0-9a-f]{64}$/

const sha256 = value => createHash('sha256').update(value).digest('hex')

/** @param {string|Buffer} value */
async function fileHash(file) {
  let info
  try { info = await lstat(file) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!info.isFile() || info.isSymbolicLink()) return null
  return sha256(await readFile(file))
}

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
  const relativePath = file => {
    const rel = relative(configDir, resolve(file))
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    return rel
  }
  const validTouchedPath = rel => {
    if (typeof rel !== 'string' || !rel || isAbsolute(rel)) return false
    const resolved = relative(configDir, resolve(configDir, rel))
    return resolved === rel && !rel.startsWith('..')
  }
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
      if (x === null) continue
      if (!x || !ID.test(x.id) || typeof x.ssh !== 'boolean' || !Array.isArray(x.present) ||
        x.present.some(name => !relevant(x.ssh).includes(name))) throw new Error('Некорректный журнал импорта')
      if (x.incremental !== undefined) {
        if (!Array.isArray(x.incremental) || x.incremental.some(name => !relevant(x.ssh).includes(name))) {
          throw new Error('Некорректный журнал импорта')
        }
      }
      if (x.touched !== undefined) {
        if (!Array.isArray(x.touched) || x.touched.some(entry =>
          !entry || typeof entry !== 'object' ||
          !validTouchedPath(entry.path) ||
          typeof entry.existed !== 'boolean' ||
          (entry.linked !== undefined && entry.linked !== true) ||
          typeof entry.hash !== 'string' || !HASH.test(entry.hash)
        )) throw new Error('Некорректный журнал импорта')
      }
    }
    return raw
  }
  const save = state => atomicWrite(stateFile, JSON.stringify(state))
  const remove = item => item && rm(join(base, item.id), { recursive: true, force: true }).catch(() => {})
  const snapshot = async ssh => {
    await mkdir(base, { recursive: true, mode: 0o700 })
    const dir = await mkdtemp(join(base, 'snapshot-'))
    const item = {
      id: dir.split(/[\\/]/).at(-1),
      ssh,
      present: [],
      touched: [],
      incremental: [],
      date: new Date().toISOString(),
    }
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
  const restoreTouched = async item => {
    const touched = Array.isArray(item.touched) ? item.touched : []
    const incremental = Array.isArray(item.incremental) ? item.incremental : []
    if (touched.length === 0) return
    for (const [index, entry] of touched.entries()) {
      const top = entry.path.split(/[\\/]/)[0]
      if (!incremental.includes(top)) continue
      const dest = resolve(configDir, entry.path)
      const rel = relativePath(dest)
      if (!rel) throw new Error('Некорректный путь в журнале импорта')
      if (entry.linked) {
        // Одинаковые байты не доказывают, что именно наша публикация состоялась.
        const staged = await lstat(join(base, item.id, `created-${index}`), { bigint: true })
        let live
        try { live = await lstat(dest, { bigint: true }) } catch (error) {
          if (error.code === 'ENOENT') continue
          throw error
        }
        if (!live.isFile() || live.dev !== staged.dev || live.ino !== staged.ino) continue
      }
      let current
      try { current = await fileHash(dest) } catch { current = null }
      // Запись не состоялась или файл уже изменён сторонним процессом — не трогаем.
      if (current !== entry.hash) continue
      if (entry.existed) {
        const source = join(base, item.id, entry.path)
        let backup
        try { backup = await readFile(source) } catch (e) {
          if (e.code === 'ENOENT') continue
          throw e
        }
        await mkdir(dirname(dest), { recursive: true })
        await atomicWrite(dest, backup)
      } else {
        await rm(dest, { force: true })
      }
    }
  }
  const restore = async item => {
    const tmp = await mkdtemp(join(base, 'restore-'))
    try {
      // Prepare every original before touching the live tree. Keep the journal
      // snapshot intact so a crash mid-restore can be replayed at startup.
      for (const name of item.present) await cp(join(base, item.id, name), join(tmp, name), { recursive: true, verbatimSymlinks: true })
      const incremental = Array.isArray(item.incremental) ? item.incremental : []
      for (const name of relevant(item.ssh)) {
        if (incremental.includes(name)) continue
        const dest = join(configDir, name)
        await rm(dest, { recursive: true, force: true })
        if (item.present.includes(name)) await rename(join(tmp, name), dest)
      }
      await restoreTouched(item)
      for (const name of incremental) {
        if (item.present.includes(name)) continue
        // Если импорт создал каталог (например themes), а снимок его не имел,
        // убираем только пустой каталог; сторонние файлы остаются на месте.
        try { await rmdir(join(configDir, name)) } catch { /* не пуст или отсутствует */ }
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
  const perform = async (ssh, work, undo = false, options = {}) => {
    const state = await recover()
    if (undo && !state.last) throw new Error('Нет импорта для отката')
    const current = await snapshot(undo ? state.last.ssh : !!ssh)
    if (Array.isArray(options.incremental)) {
      const incremental = options.incremental.filter(name => relevant(current.ssh).includes(name))
      current.incremental = [...new Set(incremental)]
    }
    try { await save({ last: state.last, pending: current }) } catch (e) { await remove(current); throw e }
    const tx = {
      async markIncremental(name) {
        if (!current.incremental.includes(name)) {
          current.incremental.push(name)
          await save({ last: state.last, pending: current })
        }
      },
      async create(file, content, publish = link) {
        const rel = relativePath(file)
        if (!rel || !current.incremental.includes(rel.split(/[\\/]/)[0])) {
          throw new Error('Файл вне раздела инкрементального импорта')
        }
        // link публикует готовый файл без перезаписи. До undo или удаления
        // снимка сохраняем второе имя для проверки принадлежности после сбоя.
        const staged = join(base, current.id, `created-${current.touched.length}`)
        await writeFile(staged, content, { mode: 0o600, flag: 'wx' })
        current.touched.push({ path: rel, existed: false, hash: sha256(content), linked: true })
        await save({ last: state.last, pending: current })
        await publish(staged, file)
      },
      async touch(file, { existed = false, content = '' } = {}) {
        const rel = relativePath(file)
        if (!rel) throw new Error('Путь вне каталога настроек')
        const top = rel.split(/[\\/]/)[0]
        if (!current.incremental.includes(top)) current.incremental.push(top)
        const entry = { path: rel, existed: !!existed, hash: sha256(content) }
        const index = current.touched.findIndex(item => item.path === rel)
        if (index >= 0) current.touched[index] = entry
        else current.touched.push(entry)
        await save({ last: state.last, pending: current })
      },
    }
    try {
      const outcome = await work(state.last, tx)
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
    run: (ssh, work, options) => serial(() => perform(ssh, work, false, options)),
    undo: () => serial(() => perform(false, async last => { await restore(last); return { ssh: last.ssh } }, true)),
    last: () => serial(async () => {
      const { last } = await recover()
      return last ? { date: last.date, ssh: last.ssh } : null
    }),
  }
}
