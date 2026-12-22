import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { DraftStore } from '../draft-store.js'
import { registerDraftHandlers } from '../ipc-handlers/draft-handlers.js'
import { IPC_CHANNELS as I } from '../../shared/ipc-channels.js'
import { EditorDrafts } from '../../renderer/core/editor-drafts.js'

const backend = () => {
  const key = randomBytes(32)
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(text) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()])
    },
    async decryptStringAsync(buf) {
      const dec = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12))
      dec.setAuthTag(buf.subarray(-16))
      return { result: Buffer.concat([dec.update(buf.subarray(12, -16)), dec.final()]).toString('utf8'), shouldReEncrypt: false }
    },
  }
}

test('R02 P0: save, edit again, disconnect before timer renews through immutable document capability', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'etty-draft-lifetime-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const store = new DraftStore({ dir: join(temp, 'eTty', 'drafts'), safeStorage: backend(), platform: 'linux' })
  await store.consent('ssh', true)
  const wc = Object.assign(new EventEmitter(), { id: 3, mainFrame: {} })
  const event = { sender: wc, senderFrame: wc.mainFrame }
  const profile = { id: 'p', host: 'host', user: 'user', port: 22 }
  const live = { fsProvider: {}, draftIdentity: { connectionId: 'p', host: 'host', user: 'user', port: 22 } }
  const sessions = new Map([[42, { webContents: wc, isSsh: true }]])
  const registry = new Map([[42, live]])
  const methods = new Map()
  registerDraftHandlers({ handle: (channel, fn) => methods.set(channel, fn) }, {
    draftStore: store, getWindow: () => ({ webContents: wc }), ptyManager: { sessions },
    sshSessionRegistry: registry, sshStore: { loadConnections: async () => [profile] },
  })
  const call = (channel, input) => methods.get(channel)(event, input)
  const api = {
    draftBind: x => call(I.DRAFT_BIND, x),
    draftPut: x => call(I.DRAFT_PUT, x),
    draftRemove: x => call(I.DRAFT_REMOVE, x),
    draftRelease: x => call(I.DRAFT_RELEASE, x),
    draftList: () => call(I.DRAFT_LIST),
    draftOpen: x => call(I.DRAFT_OPEN, x),
  }
  const d = new EditorDrafts({ api, setTimer: () => 1, clearTimer: () => {} })
  d.setConsent({ local: false, ssh: true })
  const owner = { pid: 42, ssh: { connectionId: 'p' } }
  let text = 'base'
  const tab = { modified: false, originalContent: text, originalMtime: 1, view: { state: { doc: { toString: () => text } } } }
  const s = d.register(owner, '/same', tab)
  await s.bindFlight
  const documentId = s.documentId
  assert.ok(documentId)
  text = 'first edit'
  tab.modified = true
  d.change(tab)
  await d.flush(s)
  const first = s.id
  assert.equal((await store.open(first, 1)).entry.text, text)

  // Save the original, then delay its cleanup so renewal also exercises the race.
  let unblock
  const delayed = new Promise(resolve => { unblock = resolve })
  const remove = api.draftRemove
  api.draftRemove = async items => { await delayed; return remove(items) }
  tab.originalContent = text
  tab.originalMtime = 2
  tab.modified = false
  d.saved(tab)
  assert.equal(s.id, null)
  assert.equal(s.documentId, documentId)
  text = 'second edit, offline'
  tab.modified = true
  d.change(tab)
  d.disconnect(owner)
  sessions.delete(42)
  registry.delete(42)
  owner.pid = null
  const pending = d.flush(s)
  unblock()
  await pending
  api.draftRemove = remove

  assert.notEqual(s.id, first)
  assert.equal(s.documentId, documentId)
  assert.equal(s.status, 'saved')
  const copy = await store.open(s.id, 1)
  assert.equal(copy.entry.text, text)
  assert.deepEqual(copy.entry.resource, { kind: 'ssh', path: '/same', connectionId: 'p', host: 'host', user: 'user', port: 22 })
  assert.equal((await store.open(first, 1)).code, 'stale')

  // No path/host or other owner's token can be injected on renewal.
  assert.throws(() => store.documentResource(99, documentId), /Версия/)
  assert.equal((await call(I.DRAFT_BIND, { documentId, path: '/different' })).code, 'invalid')
  for (const [key, replacement] of [['id', 'another'], ['host', 'different'], ['user', 'other'], ['port', 2200]]) {
    const original = profile[key]
    profile[key] = replacement
    assert.equal((await call(I.DRAFT_BIND, { documentId })).code, 'stale')
    profile[key] = original
  }
  // Closing the editor revokes its capability but preserves its dirty ciphertext.
  const lastId = s.id
  d.close(tab)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await call(I.DRAFT_BIND, { documentId })).code, 'stale')
  assert.equal((await store.open(lastId, 1)).entry.text, text)
  sessions.set(42, { webContents: wc, isSsh: true })
  registry.set(42, live)
  const reopened = await call(I.DRAFT_BIND, { kind: 'ssh', pid: 42, path: '/same' })
  assert.equal(reopened.ok, true)
  wc.emit('render-process-gone')
  assert.equal((await call(I.DRAFT_BIND, { documentId: reopened.documentId })).code, 'stale')
  assert.equal((await store.open(lastId, 1)).entry.text, text)
  d.destroy()
})
