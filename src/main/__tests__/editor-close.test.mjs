import test from 'node:test'
import assert from 'node:assert/strict'
import { collectOwnerDocumentEntries } from '../../renderer/core/document-targets.js'
import { CloseGroupController, createCloseSnapshot } from '../../renderer/core/editor-close.js'
import { resolveOwnerFsContext, contextKey } from '../../renderer/core/editor-save.js'

function makeDoc(text) { return { text, toString() { return this.text } } }
function makeTab(text, modified = true) {
  const doc = makeDoc(text)
  const tab = { text, doc, modified, view: { state: { get doc() { return tab.doc } } } }
  return tab
}

test('T1: collector uses live map for shown editor owner and detached maps for others; ignores saved metadata', () => {
  const tabA = makeTab('a')
  const tabB = makeTab('b')
  const tabC = makeTab('c')
  const ownerA = { ssh: null, editorState: { _detachedTabs: new Map() } }
  const ownerB = {
    ssh: { connectionId: 'h1', label: 'h1', persistence: 'tmux', sessionName: 's' },
    _sshFsAvailable: true, pid: 22,
    editorState: { _detachedTabs: new Map([['/same', tabB]]) },
  }
  const ownerC = {
    ssh: { connectionId: 'h2', label: 'h2', persistence: 'off' },
    _sshFsAvailable: true, pid: 33,
    editorState: { _detachedTabs: new Map([['/same', tabC]]) },
  }
  const ownerRestored = {
    ssh: null,
    editorState: { files: [{ path: '/saved-only', scrollTop: 0, scrollLeft: 0 }], _detachedTabs: null },
  }
  const liveTabs = new Map([['/same', tabA]])
  // Закрытие двух вкладок видит ровно два нужных буфера (A — показанный редактор, B — detached).
  const two = collectOwnerDocumentEntries({
    terminalTabs: [ownerA, ownerB],
    activeEditorOwner: ownerA,
    liveTabs,
  })
  assert.equal(two.length, 2)
  assert.deepEqual(two.map(e => e.tab), [tabA, tabB])
  assert.equal(two[0].owner, ownerA)
  assert.equal(two[1].owner, ownerB)

  // Запрос выхода видит три живых буфера и не перебирает сохранённые пути.
  const all = collectOwnerDocumentEntries({
    terminalTabs: [ownerA, ownerB, ownerC, ownerRestored],
    activeEditorOwner: ownerA,
    liveTabs,
  })
  assert.equal(all.length, 3)
  assert.deepEqual(all.map(e => e.tab), [tabA, tabB, tabC])
  assert.ok(all.every(e => e.filePath === '/same'))

  // Одна и та же ссылка на объект не дублируется, даже если встречается в двух коллекциях.
  ownerC.editorState._detachedTabs.set('/same', tabB)
  const dedup = collectOwnerDocumentEntries({
    terminalTabs: [ownerA, ownerB, ownerC],
    activeEditorOwner: ownerA,
    liveTabs,
  })
  assert.equal(dedup.length, 2)
})

test('T1: two local copies of same file with different text are two distinct buffers with conflicting resource key', async () => {
  const owner1 = { ssh: null, editorState: { _detachedTabs: new Map() } }
  const owner2 = { ssh: null, editorState: { _detachedTabs: new Map() } }
  const tab1 = makeTab('one')
  const tab2 = makeTab('two')
  const entries = [
    { owner: owner1, filePath: '/same', tab: tab1 },
    { owner: owner2, filePath: '/same', tab: tab2 },
  ]
  for (const e of entries) {
    const ctx = resolveOwnerFsContext(e.owner)
    e.resourceKey = `${contextKey(ctx)}|${e.filePath}`
    e.tab.sshOwner = e.owner
  }
  const snaps = entries.map(e => createCloseSnapshot({
    owner: e.owner,
    ownerLabel: e.owner === owner1 ? 'local-1' : 'local-2',
    filePath: e.filePath,
    tab: e.tab,
    getText: () => e.tab.text,
    getDoc: () => e.tab.doc,
    isOwned: () => true,
    isOwnerAlive: () => true,
    resourceKey: e.resourceKey,
  }))
  const errors = []
  let saves = 0
  const ctrl = new CloseGroupController({
    saveTarget: async () => { saves++; return true },
    requestDecision: async () => 'save',
    reportError: m => errors.push(m),
  })
  const res = await ctrl.prepare(snaps)
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'resource-conflict')
  assert.equal(saves, 0)
  assert.match(errors[0], /local-1/)
  assert.match(errors[0], /local-2/)
})

test('T2: group close discard revalidates versions and keeps all tabs open on stale/cancel', async () => {
  const owner = { ssh: null, documents: new Map() }
  const tabs = ['A', 'B', 'C'].map(name => {
    const tab = makeTab(name, true)
    owner.documents.set(`/p/${name}`, tab)
    return tab
  })
  const makeSnaps = () => ['A', 'B', 'C'].map((name, i) => createCloseSnapshot({
    owner,
    ownerLabel: 'local',
    filePath: `/p/${name}`,
    tab: tabs[i],
    getText: () => tabs[i].text,
    getDoc: () => tabs[i].doc,
    isOwned: () => owner.documents.get(`/p/${name}`) === tabs[i],
    isOwnerAlive: () => true,
  }))
  // Отмена не вызывает saveTarget/удаление
  let saves = 0
  const cancel = new CloseGroupController({
    saveTarget: async () => { saves++; return true },
    requestDecision: async () => 'cancel',
  })
  assert.equal((await cancel.prepare(makeSnaps())).ok, false)
  assert.equal(saves, 0)
  assert.equal(owner.documents.size, 3)

  // Изменение состава (нового документа в снимке нет) отменяет устаревшее решение
  const added = { ...makeTab('D', false), text: 'D' }
  const stale = new CloseGroupController({
    saveTarget: async () => { saves++; return true },
    requestDecision: async () => {
      owner.documents.set('/p/D', added)
      return 'discard'
    },
  })
  assert.equal((await stale.prepare(makeSnaps(), {
    compositionCurrent: () => owner.documents.size === 3 && owner.documents.has('/p/A') && owner.documents.has('/p/B') && owner.documents.has('/p/C'),
  })).ok, false)
  assert.equal(saves, 0)
  assert.equal(owner.documents.size, 4)
})
