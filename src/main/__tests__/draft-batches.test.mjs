import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { DraftStore } from '../draft-store.js'
import { registerDraftHandlers } from '../ipc-handlers/draft-handlers.js'
import { IPC_CHANNELS as I } from '../../shared/ipc-channels.js'
import { DRAFT_CONFIG as C } from '../../shared/draft-config.js'
import { acknowledgeDraftWarnings, removeDraftCopies, stageDraftClose } from '../../renderer/core/draft-batches.js'

function handlerFixture(store, requestId = 8) {
  const wc = Object.assign(new EventEmitter(), { id: 7, mainFrame: {} })
  const event = { sender: wc, senderFrame: wc.mainFrame }
  const handlers = new Map()
  registerDraftHandlers({ handle: (key, fn) => handlers.set(key, fn) }, {
    draftStore: store, getWindow: () => ({ webContents: wc }), getCloseRequestId: () => requestId,
  })
  return (key, input) => handlers.get(key)(event, input)
}

test('R02 P1: 201 simultaneous warnings, IPC bound respected, transient failure retried and stale revision not acknowledged', async () => {
  const items = Array.from({ length: C.maxBatch + 1 }, () => ({ id: randomUUID(), revision: 1 }))
  const seen = new Map()
  const batchSizes = []
  const acknowledged = new Set()
  const store = {
    releaseOwner() {},
    warning: async id => {
      seen.set(id, (seen.get(id) || 0) + 1)
      if (id === items[7].id && seen.get(id) === 1) return { ok: false, code: 'busy' }
      if (id === items[8].id) return { ok: false, code: 'stale' }
      acknowledged.add(id)
      return { ok: true }
    },
  }
  const call = handlerFixture(store)
  assert.equal((await call(I.DRAFT_WARNING, items)).code, 'invalid')
  const api = { draftWarning: async batch => {
    batchSizes.push(batch.length)
    return call(I.DRAFT_WARNING, batch)
  } }
  const result = await acknowledgeDraftWarnings(api, items)
  assert.deepEqual(batchSizes, [200, 1, 1])
  assert.equal(result.ok, false)
  assert.equal(result.results.filter(x => !x.ok).length, 1)
  assert.equal(acknowledged.size, 200)
  assert.equal(seen.get(items[7].id), 2)
  assert.equal(seen.get(items[8].id), 1)
  assert.equal(seen.get(items.at(-1).id), 1)
})

test('R02 P1: 201 removals, partial rejection and retry; only confirmed or absent IDs are invalidated', async () => {
  const items = Array.from({ length: C.maxBatch + 1 }, () => ({ id: randomUUID(), revision: 1 }))
  const remaining = new Map(items.map(x => [x.id, x]))
  const seen = new Map()
  const invalidated = []
  const batchSizes = []
  const store = {
    releaseOwner() {},
    remove: async (id, revision) => {
      seen.set(id, (seen.get(id) || 0) + 1)
      if (id === items[7].id && seen.get(id) === 1) return { ok: false, code: 'io' }
      if (id === items[8].id || !remaining.has(id)) return { ok: false, code: 'stale' }
      assert.equal(remaining.get(id).revision, revision)
      remaining.delete(id)
      return { ok: true }
    },
    list: async () => ({ ok: true, items: [...remaining.values()] }),
  }
  const call = handlerFixture(store)
  assert.equal((await call(I.DRAFT_REMOVE, items)).code, 'invalid')
  let lost = true
  const api = {
    draftRemove: async batch => {
      batchSizes.push(batch.length)
      const result = await call(I.DRAFT_REMOVE, batch)
      if (lost) { lost = false; throw Error('lost acknowledgment') }
      return result
    },
    draftList: () => call(I.DRAFT_LIST),
  }
  const result = await removeDraftCopies(api, items, id => invalidated.push(id))
  assert.deepEqual(batchSizes, [200, 200, 1])
  assert.equal(result.ok, false)
  assert.equal(result.results.filter(x => !x.ok).length, 1)
  assert.equal(remaining.size, 1)
  assert.ok(remaining.has(items[8].id))
  assert.equal(new Set(invalidated).size, 200)
  assert.equal(invalidated.includes(items[8].id), false)
  assert.equal(invalidated.includes(items.at(-1).id), true)
})

test('R02 P1: 201 staged close items remain atomic, incomplete/aborted batches never discard copies', async () => {
  // Real staging and completion; no file IO is needed to observe the deletion plan.
  const store = new DraftStore({ dir: '/synthetic-only', safeStorage: {} })
  const items = Array.from({ length: C.maxBatch + 1 }, (_, i) => ({
    id: store.bind(7, { kind: 'local', path: '/synthetic/' + i }), revision: 1,
  }))
  const removed = []
  store.remove = async (id, revision) => { removed.push({ id, revision }); return { ok: true } }
  const call = handlerFixture(store)
  assert.equal((await call(I.DRAFT_STAGE_CLOSE, { requestId: 8, items })).code, 'invalid')
  let calls = 0
  const api = { draftStageClose: async x => {
    calls++
    return call(I.DRAFT_STAGE_CLOSE, x)
  } }
  assert.equal((await stageDraftClose(api, 8, items, () => calls === 0)).ok, false)
  await store.finishClose(8)
  assert.equal(removed.length, 0)
  const foreign = { id: store.bind(99, { kind: 'local', path: '/foreign' }), revision: 1 }
  assert.equal((await stageDraftClose(api, 8, [...items.slice(0, 200), foreign])).ok, false)
  await store.finishClose(8)
  assert.equal(removed.length, 0)
  assert.equal((await stageDraftClose(api, 8, items)).ok, true)
  await store.finishClose(9)
  assert.equal(removed.length, 0)
  assert.equal((await stageDraftClose(api, 8, items)).ok, true)
  await store.finishClose(8)
  assert.deepEqual(removed, items)
})
