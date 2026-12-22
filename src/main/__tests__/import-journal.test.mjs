import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createImportJournal } from '../backup/import-journal.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'etty-import-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const put = async (name, value) => {
    if (name.includes('/')) await mkdir(join(dir, name.split('/')[0]), { recursive: true })
    await writeFile(join(dir, name), value)
  }
  const get = name => readFile(join(dir, name), 'utf8')
  await put('config.json', 'old')
  await put('themes/old.json', 'old-theme')
  await put('ssh-connections.json', 'old-ssh')
  await put('imported-keys/test.pem', 'fixture-not-key-material')
  return { dir, put, get, journal: createImportJournal(dir) }
}

test('import undo restores four stores, removing new files and preserving unrelated ones', async t => {
  const f = await fixture(t)
  await f.journal.run(true, async () => {
    await f.put('config.json', 'new')
    await f.put('themes/new.json', 'new-theme')
    await f.put('ssh-connections.json', 'new-ssh')
    await f.put('imported-keys/test.pem', 'new-fixture')
    await f.put('unrelated', 'keep')
  })
  assert.equal((await f.journal.last()).ssh, true)
  await createImportJournal(f.dir).undo()
  assert.equal(await f.get('config.json'), 'old')
  await assert.rejects(f.get('themes/new.json'), { code: 'ENOENT' })
  assert.equal(await f.get('themes/old.json'), 'old-theme')
  assert.equal(await f.get('ssh-connections.json'), 'old-ssh')
  assert.equal(await f.get('imported-keys/test.pem'), 'fixture-not-key-material')
  assert.equal(await f.get('unrelated'), 'keep')
  assert.equal(await f.journal.last(), null)
})

test('failed second import rolls back partial writes and keeps previous undo point', async t => {
  const f = await fixture(t)
  await f.journal.run(false, () => f.put('config.json', 'first'))
  await assert.rejects(f.journal.run(true, async () => {
    await f.put('config.json', 'partial')
    await f.put('ssh-connections.json', 'partial')
    throw new Error('disk error')
  }), /disk error/)
  assert.equal(await f.get('config.json'), 'first')
  assert.equal(await f.get('ssh-connections.json'), 'old-ssh')
  await f.put('ssh-connections.json', 'new independent edit')
  await f.journal.undo()
  assert.equal(await f.get('config.json'), 'old')
  assert.equal(await f.get('ssh-connections.json'), 'new independent edit')
})

test('recovery replays a persisted pending transaction after abrupt exit', async t => {
  const f = await fixture(t)
  await mkdir(join(f.dir, 'import-rollback', 'snapshot-Abcdef'), { recursive: true })
  const base = join(f.dir, 'import-rollback')
  await writeFile(join(base, 'snapshot-Abcdef/config.json'), 'recovered')
  await writeFile(join(base, 'state.json'), JSON.stringify({ last: null, pending: {
    id: 'snapshot-Abcdef', present: ['config.json'], ssh: false
  } }))
  await f.journal.recover()
  assert.equal(await f.get('config.json'), 'recovered')
  assert.equal(await f.get('ssh-connections.json'), 'old-ssh')
  await assert.rejects(f.get('themes/old.json'), { code: 'ENOENT' })
  assert.equal(await f.journal.last(), null)
})
