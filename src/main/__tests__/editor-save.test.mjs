import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DocumentSaveController,
  buildSaveTarget,
  resolveOwnerFsContext,
  contextKey,
} from '../../renderer/core/editor-save.js'
import { CloseGroupController, createCloseSnapshot } from '../../renderer/core/editor-close.js'

function makeDoc(text) {
  return { text, toString() { return this.text } }
}

function makeTab(text, { mtime = 1000, modified = true } = {}) {
  const doc = makeDoc(text)
  const tab = {
    text,
    doc,
    originalContent: '',
    originalMtime: mtime,
    modified,
    baseUncertain: false,
    view: { state: { get doc() { return tab.doc } } },
  }
  return tab
}

function edit(tab, text) {
  tab.text = text
  tab.doc = makeDoc(text)
}

function makeOwner(overrides = {}) {
  return {
    ssh: null,
    pid: 1,
    _sshFsAvailable: false,
    documents: new Map(),
    editorState: { _detachedTabs: new Map() },
    ...overrides,
  }
}

function makeTarget(owner, filePath, tab, { isActive = () => false, resolveContext = resolveOwnerFsContext } = {}) {
  const ownedBy = () => {
    if (owner.documents.get(filePath) === tab) return true
    return owner.editorState?._detachedTabs?.get(filePath) === tab
  }
  return buildSaveTarget({
    owner,
    tab,
    filePath,
    getText: () => tab.text,
    getDoc: () => tab.doc,
    isOwned: ownedBy,
    isActive,
    resolveContext,
  })
}

function makeFs({ diskMtime = 1000, statErrors = [], writeErrors = [], onWrite = null, onStat = null } = {}) {
  const journal = []
  let statCalls = 0
  let writeCalls = 0
  const state = { mtime: diskMtime }
  const api = {
    async fsStatFile(filePath, ctx) {
      statCalls++
      if (onStat) await onStat(statCalls, filePath, ctx)
      if (statErrors.length >= statCalls) {
        const err = statErrors[statCalls - 1]
        if (err) return typeof err === 'function' ? err() : err
      }
      return { success: true, mtimeMs: state.mtime }
    },
    async fsWriteFile(filePath, content, ctx) {
      writeCalls++
      if (onWrite) await onWrite(writeCalls, filePath, content, ctx)
      if (writeErrors.length >= writeCalls) {
        const err = writeErrors[writeCalls - 1]
        if (err) return typeof err === 'function' ? err() : err
      }
      journal.push({ filePath, content, ctx: ctx ? { ...ctx } : ctx })
      return { success: true }
    },
  }
  return { api, journal, state, get statCalls() { return statCalls }, get writeCalls() { return writeCalls } }
}

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

test('E1: save writes the target document and context, not the active tab', async () => {
  const fs = makeFs({ diskMtime: 1000 })
  const controller = new DocumentSaveController({ api: fs.api })
  const owner = makeOwner()
  const tabA = makeTab('A changed')
  const tabB = makeTab('B changed')
  owner.documents.set('/p/a', tabA)
  owner.documents.set('/p/b', tabB)

  const result = await controller.save(makeTarget(owner, '/p/a', tabA))
  assert.equal(result, true)
  assert.equal(fs.journal.length, 1)
  assert.equal(fs.journal[0].filePath, '/p/a')
  assert.equal(fs.journal[0].content, 'A changed')
  assert.deepEqual(fs.journal[0].ctx, { kind: 'local' })
  assert.equal(tabA.modified, false)
  assert.equal(tabB.modified, true)
  assert.equal(tabB.text, 'B changed')
})

test('E2: delayed stat keeps explicit local context when active terminal switches to SSH', async () => {
  const gate = deferred()
  const fs = makeFs({ diskMtime: 1000, onStat: () => gate.promise })
  const controller = new DocumentSaveController({ api: fs.api })
  const localOwner = makeOwner()
  const sshOwner = makeOwner({ ssh: { connectionId: 'h' }, pid: 42, _sshFsAvailable: true })
  const tabA = makeTab('local text')
  const tabB = makeTab('ssh text')
  localOwner.documents.set('/same/path', tabA)
  sshOwner.documents.set('/same/path', tabB)

  const promise = controller.save(makeTarget(localOwner, '/same/path', tabA))
  // Переключились на SSH с тем же путём, пока stat ещё не вернулся.
  localOwner.documents.delete('/same/path')
  localOwner.editorState._detachedTabs.set('/same/path', tabA)
  sshOwner.documents.set('/same/path', tabB)
  gate.resolve()
  const result = await promise
  assert.equal(result, true)
  assert.equal(fs.journal.length, 1)
  assert.deepEqual(fs.journal[0].ctx, { kind: 'local' })
  assert.equal(fs.journal[0].content, 'local text')
  assert.equal(tabB.modified, true)
})

test('E2: SSH context loss during delayed stat aborts without local fallback', async () => {
  const gate = deferred()
  const fs = makeFs({ diskMtime: 1000, onStat: () => gate.promise })
  const controller = new DocumentSaveController({ api: fs.api })
  const owner = makeOwner({ ssh: { connectionId: 'h' }, pid: 42, _sshFsAvailable: true })
  const tab = makeTab('remote text')
  owner.documents.set('/same/path', tab)
  const promise = controller.save(makeTarget(owner, '/same/path', tab))
  owner.pid = 43
  gate.resolve()
  assert.equal(await promise, false)
  assert.equal(fs.journal.length, 0)
  assert.equal(tab.modified, true)
})

test('E2: new text during write is preserved and modified recalculated relative to written version', async () => {
  const gate = deferred()
  const writeStarted = deferred()
  const fs = makeFs({
    diskMtime: 1000,
    onWrite: () => { writeStarted.resolve(); return gate.promise },
  })
  const controller = new DocumentSaveController({ api: fs.api })
  const owner = makeOwner()
  const tab = makeTab('v1')
  owner.documents.set('/p', tab)
  const promise = controller.save(makeTarget(owner, '/p', tab))
  await writeStarted.promise
  edit(tab, 'v2')
  gate.resolve()
  const result = await promise
  assert.equal(result, false)
  assert.equal(fs.journal.length, 1)
  assert.equal(fs.journal[0].content, 'v1')
  assert.equal(tab.text, 'v2')
  assert.equal(tab.originalContent, 'v1')
  assert.equal(tab.modified, true)
})

test('E3: pre-stat failure writes nothing; write failure makes one attempt; post-stat failure marks base uncertain', async () => {
  {
    const fs = makeFs({ statErrors: [{ success: false, error: 'EACCES' }] })
    const controller = new DocumentSaveController({ api: fs.api })
    const owner = makeOwner(); owner.documents.set('/p', makeTab('x'))
    const tab = owner.documents.get('/p')
    const errors = []
    const result = await controller.save(makeTarget(owner, '/p', tab), { onError: m => errors.push(m) })
    assert.equal(result, false)
    assert.equal(fs.journal.length, 0)
    assert.equal(fs.writeCalls, 0)
    assert.match(errors[0], /EACCES/)
  }
  {
    const fs = makeFs({ writeErrors: [{ success: false, error: 'EROFS' }] })
    const controller = new DocumentSaveController({ api: fs.api })
    const owner = makeOwner(); const tab = makeTab('x'); owner.documents.set('/p', tab)
    const result = await controller.save(makeTarget(owner, '/p', tab))
    assert.equal(result, false)
    assert.equal(fs.writeCalls, 1)
    assert.equal(fs.journal.length, 0)
    assert.equal(tab.modified, true)
  }
  {
    const fs = makeFs({ statErrors: [null, { success: false, error: 'EIO' }] })
    const controller = new DocumentSaveController({ api: fs.api })
    const owner = makeOwner(); const tab = makeTab('x'); owner.documents.set('/p', tab)
    const errors = []
    const result = await controller.save(makeTarget(owner, '/p', tab), { onError: m => errors.push(m) })
    assert.equal(result, false)
    assert.equal(fs.writeCalls, 1)
    assert.equal(tab.baseUncertain, true)
    assert.equal(tab.originalMtime, null)
    assert.match(errors.at(-1), /Файл записан, не удалось проверить состояние/)
  }
  {
    // rejected Promise тоже ловится
    const api = {
      async fsStatFile() { throw new Error('boom') },
      async fsWriteFile() { throw new Error('must not write') },
    }
    const controller = new DocumentSaveController({ api })
    const owner = makeOwner(); const tab = makeTab('x'); owner.documents.set('/p', tab)
    assert.equal(await controller.save(makeTarget(owner, '/p', tab)), false)
    assert.equal(tab.modified, true)
  }
})

test('E3: double click does not create concurrent writes; base-uncertain requires fresh decision', async () => {
  const gate = deferred()
  const fs = makeFs({ diskMtime: 1000, onWrite: () => gate.promise })
  const controller = new DocumentSaveController({ api: fs.api })
  const owner = makeOwner(); const tab = makeTab('x'); owner.documents.set('/p', tab)
  const target = makeTarget(owner, '/p', tab)
  const first = controller.save(target)
  const second = await controller.save(target)
  assert.equal(second, false)
  gate.resolve()
  assert.equal(await first, true)
  assert.equal(fs.writeCalls, 1)

  // После неудачного контрольного stat повторная запись идёт только через решение конфликта.
  const fs2 = makeFs({ statErrors: [null, { success: false }] })
  const c2 = new DocumentSaveController({ api: fs2.api })
  const tab2 = makeTab('y'); owner.documents.set('/q', tab2)
  const conflicts = []
  await c2.save(makeTarget(owner, '/q', tab2))
  assert.equal(tab2.baseUncertain, true)
  const res = await c2.save(makeTarget(owner, '/q', tab2), {
    requestConflict: async info => { conflicts.push(info); return 'cancel' },
  })
  assert.equal(res, false)
  assert.equal(conflicts.length, 1)
  assert.equal(fs2.journal.length, 1)
})

test('E4: conflict decision is awaited; re-requested if disk changed again; cancel keeps buffer', async () => {
  const fs = makeFs({ diskMtime: 2000 })
  let conflictCalls = 0
  const controller = new DocumentSaveController({ api: fs.api })
  const owner = makeOwner(); const tab = makeTab('mine', { mtime: 1000 }); owner.documents.set('/p', tab)
  const target = makeTarget(owner, '/p', tab)

  const cancelled = await controller.save(target, {
    requestConflict: async () => { conflictCalls++; return 'cancel' },
  })
  assert.equal(cancelled, false)
  assert.equal(conflictCalls, 1)
  assert.equal(fs.journal.length, 0)
  assert.equal(tab.text, 'mine')

  conflictCalls = 0
  const seen = []
  const api = {
    async fsStatFile() {
      // первый stat — конфликт 2000, проверка после overwrite — 3000 (диск снова изменился),
      // затем снова 3000 (подтверждение) и финальный post-stat 3000
      const list = [2000, 3000, 3000, 3000]
      return { success: true, mtimeMs: list[Math.min(seen.length, list.length - 1)] }
    },
    async fsWriteFile(path, content, ctx) {
      journal.push({ path, content, ctx })
      return { success: true }
    },
  }
  const journal = []
  const c2 = new DocumentSaveController({ api })
  const res = await c2.save(makeTarget(owner, '/p', tab), {
    requestConflict: async info => { seen.push(info.diskMtime); conflictCalls++; return 'overwrite' },
  })
  assert.equal(res, true)
  assert.equal(conflictCalls, 2)
  assert.deepEqual(seen, [2000, 3000])
  assert.equal(journal.length, 1)
  assert.equal(tab.originalMtime, 3000)
  assert.equal(tab.modified, false)
})

test('E6: group snapshot ordering and decisions', async () => {
  const owner = makeOwner({ ssh: null })
  assert.equal(contextKey(resolveOwnerFsContext(owner)), 'local')
  const makeDocTab = (name, modified) => {
    owner.documents.set(`/p/${name}`, makeTab(name, { modified }))
    return owner.documents.get(`/p/${name}`)
  }
  const names = ['A', 'B', 'C', 'D']
  const tabs = Object.fromEntries(names.map(n => [n, makeDocTab(n, true)]))

  // Порядок групп: all=ABCD, except B=ACD, left B=A, right B=CD
  const snapshotFor = paths => {
    owner.documents = new Map()
    const snaps = []
    for (const p of paths) {
      const tab = tabs[p]
      owner.documents.set(`/p/${p}`, tab)
      snaps.push(createCloseSnapshot({
        owner, ownerLabel: 'local', filePath: `/p/${p}`, tab,
        getText: () => tab.text, getDoc: () => tab.doc,
        isOwned: () => owner.documents.get(`/p/${p}`) === tab,
        isOwnerAlive: () => true,
      }))
    }
    return snaps
  }
  const groups = {
    all: ['A', 'B', 'C', 'D'],
    exceptB: ['A', 'C', 'D'],
    leftB: ['A'],
    rightB: ['C', 'D'],
  }
  for (const [key, expected] of Object.entries(groups)) {
    for (const s of Object.values(tabs)) s.modified = true
    const snaps = snapshotFor(expected)
    const decisions = []
    const saved = []
    const ctrl = new CloseGroupController({
      saveTarget: async s => { saved.push(s.filePath); s.tab.modified = false; return true },
      requestDecision: async ({ dirty }) => { decisions.push(dirty.map(d => d.filePath)); return 'save' },
    })
    const res = await ctrl.prepare(snaps)
    assert.equal(res.ok, true)
    assert.deepEqual(decisions[0], expected.map(p => `/p/${p}`))
    assert.deepEqual(saved, expected.map(p => `/p/${p}`))
    assert.equal(key, key)
  }

  // Отмена — без сохранений
  {
    const snaps = snapshotFor(['A', 'B'])
    let saved = 0
    const ctrl = new CloseGroupController({
      saveTarget: async () => { saved++; return true },
      requestDecision: async () => 'cancel',
    })
    assert.equal((await ctrl.prepare(snaps)).ok, false)
    assert.equal(saved, 0)
  }

  // Ошибка на втором сохранении — первый остаётся записанным, все вкладки живы
  {
    const snaps = snapshotFor(['A', 'B', 'C'])
    const saved = []
    const ctrl = new CloseGroupController({
      saveTarget: async s => { saved.push(s.filePath); if (saved.length === 2) return false; s.tab.modified = false; return true },
      requestDecision: async () => 'save',
    })
    const res = await ctrl.prepare(snaps)
    assert.equal(res.ok, false)
    assert.deepEqual(saved, ['/p/A', '/p/B'])
    assert.equal(owner.documents.has('/p/A'), true)
  }

  // Изменение файла во время диалога отменяет устаревшее решение (в т.ч. для чистых документов)
  {
    tabs.A.modified = true
    tabs.D.modified = false
    const snaps = snapshotFor(['A', 'D'])
    const ctrl = new CloseGroupController({
      saveTarget: async () => true,
      requestDecision: async () => { edit(snaps[1].tab, 'D edited'); return 'discard' },
    })
    const res = await ctrl.prepare(snaps)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'stale')
  }

  // Два буфера одного локального ресурса с разными изменениями — массовое сохранение остановлено
  {
    owner.documents = new Map()
    const owner2 = makeOwner({ ssh: null })
    const t1 = makeTab('one')
    const t2 = makeTab('two')
    owner.documents.set('/same', t1)
    owner2.documents.set('/same', t2)
    const snaps = [t1, t2].map((tab, i) => createCloseSnapshot({
      owner: i === 0 ? owner : owner2,
      ownerLabel: i === 0 ? 'local-1' : 'local-2',
      filePath: '/same',
      tab,
      getText: () => tab.text,
      getDoc: () => tab.doc,
      isOwned: () => true,
      isOwnerAlive: () => true,
      resourceKey: 'local|/same',
    }))
    const errors = []
    const ctrl = new CloseGroupController({
      saveTarget: async () => true,
      requestDecision: async () => 'save',
      reportError: m => errors.push(m),
    })
    const res = await ctrl.prepare(snaps)
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'resource-conflict')
    assert.match(errors[0], /local-1/)
    assert.match(errors[0], /local-2/)
  }
})
