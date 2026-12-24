import test from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseAgentList, TMUX_AGENT_LIST_SCRIPT } from '../ssh/tmux-agent-metadata.js'
import assert from 'node:assert/strict'
import { AgentMonitor } from '../../renderer/features/sessions/agent-monitor.js'
import { remoteConnectionKey } from '../../shared/ssh-agent-connection.js'
import { SessionsDialog } from '../../renderer/features/sessions/sessions-dialog.js'
import { SshPanel } from '../../renderer/features/ssh/ssh-panel.js'
import { buildSessionRows } from '../../renderer/features/sessions/session-rows.js'

const host = { id: 'h1', host: 'example.invalid', user: 'qa', tmuxSocket: 'isolated' }
const other = { ...host, id: 'h2', host: 'other.invalid' }
const labels = { codex: 'Codex', claude: 'Claude' }
const makeTab = (id = 'one', connection = host, pid = 10) => ({
  tabId: id, pid, ssh: { connectionId: connection.id, persistence: 'tmux', sessionName: 'desk' }
})
const session = (command, at, paneId = '%1', sessionId = '$1', createdAt = 1000) => ({
  name: 'desk', currentCommand: command, createdAt, observedAt: at,
  agentMetadata: { name: 'desk', command, createdAt, observedAt: at, sessionId, windowId: '@1', paneId }
})
function fixture(t) {
  let now = 2000
  let published = {}
  const monitor = new AgentMonitor({
    api: {}, bus: { emit(topic, value) { if (topic === 'agents.observed') published = value } },
    store: { set() {} }, clock: () => now, candidates: () => Object.keys(labels).map(id => ({ id, bases: [id] }))
  })
  t.after(() => monitor.destroy())
  const tab = makeTab()
  monitor.attach(tab, host, remoteConnectionKey(host), 1)
  const tick = () => ++now
  const begin = (connection = host) => { tick(); return monitor.beginRemoteRefresh(connection) }
  const apply = (request, command, pane, connection = host) => {
    const remote = session(command, tick(), pane)
    monitor.applyRemoteRefresh(request, connection, [remote])
    return remote
  }
  const rows = (remote, tabs = [tab], connection = host) => buildSessionRows({
    tabs, active: tab, connections: [host, other], discovered: new Map([[connection.id, [remote]]]),
    agentLabels: labels, observed: monitor.snapshot(), now
  })
  const expect = (agentId, target = tab) => {
    assert.equal(monitor.snapshot()[target.tabId]?.agentId ?? null, agentId)
    assert.equal(published[target.tabId]?.agentId ?? null, agentId)
  }
  return { monitor, tab, tick, begin, apply, rows, expect }
}

test('R03 P1: Codex → Claude uses the same observation for rows, badge and history', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const remote = f.apply(f.begin(), 'claude')
  f.expect('claude')
  assert.equal(f.rows(remote)[0].agent, 'Claude')
  assert.deepEqual(f.monitor.history.map(e => e.agentId), ['codex', 'claude'])
})

test('R03 P1: Codex → Bash clears observed identity and records inactivity', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  f.tab.isBusy = true
  f.tab.activeAgentId = 'codex'
  const remote = f.apply(f.begin(), 'bash')
  f.expect(null)
  assert.equal(f.rows(remote)[0].agent, '')
  assert.equal(f.rows(remote)[0].state, 'Оболочка')
  assert.equal(f.rows(remote)[0].selectedAgent, '')
  assert.equal(f.monitor.history.at(-1).phase, 'inactive')
})

test('R03 P1: delayed older request cannot overwrite newer result, even with later receipt timestamp', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const old = f.begin()
  const fresh = f.begin()
  f.apply(fresh, 'claude')
  f.apply(old, 'codex')
  f.expect('claude')
  assert.equal(f.monitor.history.at(-1).agentId, 'claude')
})

test('R03 P1: changing pane resets generation, prior history cannot navigate to other pane', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex', '%1')
  const previous = f.monitor.snapshot().one.generation
  const remote = f.apply(f.begin(), 'claude', '%2')
  f.expect('claude')
  assert.notEqual(f.monitor.snapshot().one.generation, previous)
  assert.equal(f.rows(remote)[0].agent, 'Claude')
  assert.equal(f.monitor.history[0].generation, previous)
})

test('R03 P1: reconnect with new PID rejects in-flight list; row cannot reintroduce stale snapshot', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const old = f.begin()
  f.tab.pid = 11
  f.monitor.attach(f.tab, host)
  const remote = f.apply(old, 'codex')
  f.expect(null)
  assert.equal(f.rows(remote)[0].agent, '')
  f.apply(f.begin(), 'claude')
  f.expect('claude')
})

test('R03 P1: same session/pane names on different hosts never share state', t => {
  const f = fixture(t)
  const second = makeTab('two', other, 20)
  f.monitor.attach(second, other)
  f.apply(f.begin(other), 'codex', '%1', other)
  const remote = f.apply(f.begin(), 'claude')
  f.expect('claude')
  f.expect('codex', second)
  assert.equal(f.rows(remote, [f.tab, second]).find(r => r.tabId === 'two').agent, 'Codex')
})

test('main resync and list share order: old result with equal milliseconds is rejected', t => {
  const f = fixture(t)
  const request = f.begin()
  const at = f.tick()
  const row = session('claude', at)
  row.agentMetadata.order = 12
  f.monitor.applyRemoteRefresh(request, host, [row])
  const info = {
    connectionId: host.id, connectionKey: remoteConnectionKey(host), ownerOrder: 1, sessionName: 'desk',
    socketName: host.tmuxSocket, observedAt: at, order: 11,
    agentMetadata: { ...session('codex', at).agentMetadata, order: 11 }
  }
  assert.equal(f.monitor.remote(f.tab, 'codex', '', info), false)
  f.expect('claude')
  // Fresh resync also has the same millisecond, but a greater main sequence.
  info.order = 13
  info.agentMetadata.order = 13
  assert.equal(f.monitor.remote(f.tab, 'codex', '', info), true)
  f.expect('codex')
})

test('partial refresh, wrong pane metadata, changed host with same id cannot promote state', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const old = f.begin()
  const at = f.tick()
  f.monitor.applyRemoteRefresh(old, { ...host, host: 'changed.invalid' }, [session('claude', at)])
  f.expect('codex')
  const request = f.begin()
  const fresh = session('bash', f.tick())
  f.monitor.applyRemoteRefresh(request, host, [{ ...fresh, agentMetadata: null }])
  f.expect('codex')
  f.monitor.applyRemoteRefresh(request, host, [{ ...fresh, agentMetadata: { ...fresh.agentMetadata, name: 'different' } }])
  f.expect('codex')
  f.monitor.applyRemoteRefresh(request, host, [fresh])
  f.expect(null)
})

test('recreated same-name session cannot inherit an attached client until reconnect', t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const request = f.begin()
  f.monitor.applyRemoteRefresh(request, host, [session('claude', f.tick(), '%2', '$2', 1500)])
  f.expect(null)
  f.apply(f.begin(), 'claude')
  f.expect(null)
  f.tab.pid = 12
  f.monitor.attach(f.tab, host)
  f.apply(f.begin(), 'claude')
  f.expect('claude')
})

test('manual dialog fetch invokes same AgentMonitor; closing it drops a delayed response', async t => {
  const f = fixture(t)
  const modal = { isOpen: true }
  let command = 'claude'
  let resolve
  const dialog = Object.create(SessionsDialog.prototype)
  Object.assign(dialog, {
    _api: { sshSessionsList: async (id, force, metadata) => {
      assert.deepEqual([id, force, metadata], [host.id, true, true])
      return command ? { success: true, connectionKey: remoteConnectionKey(host), sessions: [session(command, f.tick())] }
        : new Promise(r => { resolve = r })
    } },
    _hosts: { value: host.id }, _modal: modal, _run: 0, _discovered: new Map(), _remote: { element: {} },
    _status: {}, _render() {}, _getConnections: () => [host],
    _beginRemoteRefresh: c => f.begin(c),
    _applyRemoteRefresh: (...args) => f.monitor.applyRemoteRefresh(...args)
  })
  const oldDocument = globalThis.document
  globalThis.document = { activeElement: {} }
  t.after(() => { if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument })
  f.apply(f.begin(), 'codex')
  await dialog._fetch()
  f.expect('claude')
  assert.equal(f.rows(dialog._discovered.get(host.id)[0])[0].agent, 'Claude')
  command = null
  const pending = dialog._fetch()
  dialog._closed()
  modal.isOpen = false
  resolve({ success: true, connectionKey: remoteConnectionKey(host), sessions: [session('bash', f.tick())] })
  await pending
  f.expect('claude')
})

test('sidebar refresh requests metadata only on explicit refresh, including one queued behind a poll', async t => {
  const f = fixture(t)
  f.apply(f.begin(), 'codex')
  const panel = Object.create(SshPanel.prototype)
  let resolvePoll, resolved
  const forcedComplete = new Promise(r => { resolved = r })
  const calls = []
  Object.assign(panel, {
    _expanded: new Set([host.id]), _sessionsState: new Map(), _loadingIds: new Set(),
    _reloadQueued: new Set(), _forcedReloads: new Set(), getConnection: () => host,
    _setSessionsState() {}, _api: { sshSessionsList: async (...args) => {
      calls.push(args)
      if (!args[1]) return new Promise(r => { resolvePoll = r })
      return { success: true, connectionKey: remoteConnectionKey(host), sessions: [session('bash', f.tick())] }
    } },
    _beginRemoteRefresh: c => f.begin(c),
    _applyRemoteRefresh: (...args) => { f.monitor.applyRemoteRefresh(...args); resolved() }
  })
  const poll = panel._loadSessions(host.id)
  await panel._loadSessions(host.id, { force: true })
  resolvePoll({ success: true, sessions: [session('codex', f.tick())] })
  await poll
  await forcedComplete
  assert.deepEqual(calls, [[host.id, false, false], [host.id, true, true]])
  f.expect(null)
})

test('real isolated tmux process snapshots drive Codex → Claude → Bash with no screen reads', async t => {
  if (process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0 || spawnSync('cc', ['--version']).status !== 0) {
    return t.skip('requires tmux and C compiler')
  }
  const dir = mkdtempSync(join(tmpdir(), 'etty-r03-review-'))
  const socket = 'etty-r03-review-' + randomUUID()
  const env = { ...process.env, HOME: dir, TERM: 'xterm-256color' }
  delete env.TMUX
  const tm = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, cwd: dir, encoding: 'utf8' })
  t.after(() => { try { tm('kill-server') } catch {} rmSync(dir, { recursive: true, force: true }) })
  for (const name of ['codex', 'claude']) {
    execFileSync('cc', ['-x','c','-','-o',join(dir,name)], { input: '#include <unistd.h>\nint main(void){sleep(60);return 0;}\n' })
  }
  tm('-f', '/dev/null', 'new-session', '-d', '-s', 'desk', '/bin/bash --noprofile --norc')
  const f = fixture(t)
  const waitFor = async command => {
    for (let n = 0; n < 40; n++) {
      const req = f.begin()
      const rows = parseAgentList(execFileSync('sh', ['-c', TMUX_AGENT_LIST_SCRIPT, '--', socket], { env, cwd: dir }), f.tick())
      const row = rows.find(s => s.name === 'desk')
      if (row?.agentMetadata?.command === command) {
        f.monitor.applyRemoteRefresh(req, host, rows)
        return
      }
      await new Promise(r => setTimeout(r, 40))
    }
    assert.fail('Timed out waiting for metadata command ' + command)
  }
  await waitFor('bash')
  tm('send-keys', '-t', 'desk', '-l', './codex')
  tm('send-keys', '-t', 'desk', 'Enter')
  await waitFor('codex')
  f.expect('codex')
  tm('send-keys', '-t', 'desk', 'C-c')
  await waitFor('bash')
  f.expect(null)
  tm('send-keys', '-t', 'desk', '-l', './claude')
  tm('send-keys', '-t', 'desk', 'Enter')
  await waitFor('claude')
  f.expect('claude')
  tm('send-keys', '-t', 'desk', 'C-c')
  await waitFor('bash')
  f.expect(null)
  assert.equal(f.monitor.history.at(-1).phase, 'inactive')
})

test('resync event queued for old SSH owner is rejected even with identical PID and clock tick', t => {
  const f = fixture(t)
  const at = f.tick()
  f.monitor.attach(f.tab, host, remoteConnectionKey(host), 2)
  const info = {
    connectionId: host.id, connectionKey: remoteConnectionKey(host), ownerOrder: 1,
    sessionName: 'desk', socketName: host.tmuxSocket, observedAt: at, order: 3,
    agentMetadata: session('codex', at).agentMetadata
  }
  assert.equal(f.monitor.remote(f.tab, 'codex', '', info), false)
  f.expect(null)
  info.ownerOrder = 2
  assert.equal(f.monitor.remote(f.tab, 'codex', '', info), true)
  f.expect('codex')
})

test('initial resync started before renderer attaches is valid only with the exact new owner', t => {
  const f = fixture(t)
  const before = f.tick()
  f.tick()
  f.monitor.attach(f.tab, host, remoteConnectionKey(host), 4)
  const info = {
    connectionId: host.id, connectionKey: remoteConnectionKey(host), ownerOrder: 4,
    sessionName: 'desk', socketName: host.tmuxSocket, observedAt: before, order: 5,
    agentMetadata: session('codex', before).agentMetadata
  }
  assert.equal(f.monitor.remote(f.tab, 'codex', '', info), true)
  f.expect('codex')
})

test('managed tmux ignores OSC 7501 reports for name/phase/badge/history and keeps refresh path', t => {
  const f = fixture(t)
  const fake = '\x1b]7501;state=blocked:app=codex:kind=question\x07'
  f.monitor.data(f.tab, fake)
  f.expect(null)
  assert.notEqual(f.monitor.snapshot().one.phase, 'question')
  assert.equal(f.monitor.history.length, 0)
  const remote = f.apply(f.begin(), 'codex')
  f.expect('codex')
  assert.equal(f.monitor.snapshot().one.phase, 'unknown')
  assert.equal(f.rows(remote)[0].agent, 'Codex')
  assert.equal(f.monitor.history.at(-1).phase, 'unknown')
  f.monitor.data(f.tab, fake)
  assert.notEqual(f.monitor.snapshot().one.phase, 'question')
  const bash = f.apply(f.begin(), 'bash')
  f.expect(null)
  assert.equal(f.rows(bash)[0].agent, '')
  assert.equal(f.monitor.history.at(-1).phase, 'inactive')
  assert.equal(f.monitor.history.some(e => e.phaseSource === 'osc7501'), false)
})
