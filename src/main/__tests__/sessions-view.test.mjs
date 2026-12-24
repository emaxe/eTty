import test from 'node:test'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import { buildSessionRows, filterSessionRows, sessionGroup } from '../../renderer/features/sessions/session-rows.js'
import { needsAttention, PHASE_LABELS } from '../../renderer/features/sessions/agent-state.js'
import { resumeSessionRow, isNamedTmuxTab } from '../../renderer/features/sessions/session-resume.js'
import { buildRemoteAttachCommand, buildRemoteInitCommand } from '../ssh/remote-shell-hooks.js'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'

const host = { id: 'workspace', label: 'Домашний Mac' }
const tab = { tabId: 'one', pid: 99, isBusy: true, activeAgentId: 'codex', remoteCwd: '/srv/agentnaya', ssh: { connectionId: host.id, persistence: 'tmux', sessionName: 'desk' } }
const local = { tabId: 'local', pid: 100, rootPath: '/dev/etty', folderName: 'eTty' }

test('session list deduplicates live/remote sessions and does not infer an agent from an unknown command', () => {
  const rows = buildSessionRows({
    tabs: [{ ...tab, tabId: 'closed', pid: null }, tab, local],
    active: local,
    connections: [host],
    discovered: new Map([[host.id, [
      { name: 'desk', attached: 1, activityAt: 3000, currentCommand: 'codex' },
      { name: 'notes', attached: 0, activityAt: 2000, currentCommand: 'node' },
      { name: 'writing', attached: 1, activityAt: 1000, currentCommand: 'opencode' }
    ]]]),
    agentLabels: { codex: 'Codex', opencode: 'OpenCode' },
    observed: { one: { agentId: 'codex', phase: 'unknown', source: 'tmux', observedAt: 3000, generation: 1 } },
  })
  assert.equal(rows.length, 4)
  assert.equal(rows[0].tabId, 'local')
  assert.equal(rows.find(r => r.title === 'desk').agent, 'Codex')
  assert.equal(rows.find(r => r.title === 'desk').tabId, 'one')
  assert.equal(rows.find(r => r.title === 'notes').agent, '')
  assert.equal(rows.find(r => r.title === 'writing').agent, 'OpenCode')
  assert.equal(filterSessionRows(rows, 'домашний agentnaya codex')[0].tabId, 'one')
})

test('S1: opening discovered tmux session deduplicated onto a disconnected tab uses resumeOnly before switchTo', () => {
  const disconnected = {
    tabId: 'one', pid: null, rootPath: '/home', folderName: 'Домашний Mac',
    ssh: { connectionId: 'workspace', persistence: 'tmux', sessionName: 'desk' },
    term: { focus() {} },
  }
  const rows = buildSessionRows({
    tabs: [disconnected],
    active: null,
    connections: [host],
    discovered: new Map([['workspace', [{ name: 'desk', attached: 1 }]]]),
    agentLabels: {},
  })
  const row = rows.find(r => r.title === 'desk')
  assert.equal(row.tabId, 'one')
  let resumeOnlyAtSwitch = null
  let connects = 0
  const result = resumeSessionRow(row, {
    tabs: [disconnected],
    switchTo: () => { resumeOnlyAtSwitch = disconnected.ssh.resumeOnly },
    connectSshTab: () => { connects++ },
  })
  assert.equal(resumeOnlyAtSwitch, true)
  assert.equal(connects, 1)
  assert.equal(result.action, 'switch-connect')
  assert.equal(disconnected.ssh.resumeOnly, true)
})

test('S2: only remote/live/ordinary SSH/local/repeated click/equal names on two servers', () => {
  // Только remote-строка -> точное имя и resumeOnly
  const remoteRows = buildSessionRows({
    tabs: [local],
    active: local,
    connections: [host],
    discovered: new Map([['workspace', [{ name: 'desk', attached: 0 }]]]),
    agentLabels: {},
  })
  const remoteRow = remoteRows.find(r => r.title === 'desk')
  assert.equal(remoteRow.tabId, undefined)
  const remoteCalls = []
  resumeSessionRow(remoteRow, { connectSsh: p => remoteCalls.push(p) })
  assert.deepEqual(remoteCalls, [{ connectionId: 'workspace', persistence: 'tmux', sessionName: 'desk', resumeOnly: true }])

  // Живая подключённая tmux-вкладка — только switchTo, без повторного connect
  const liveSsh = {
    tabId: 'live', pid: 99, ssh: { connectionId: 'workspace', persistence: 'tmux', sessionName: 'desk' },
    term: { focus() {} },
  }
  let switched = 0
  let connects = 0
  resumeSessionRow({ tabId: 'live' }, {
    tabs: [liveSsh],
    switchTo: () => { switched++ },
    connectSshTab: () => { connects++ },
  })
  assert.equal(switched, 1)
  assert.equal(connects, 0)
  assert.equal(liveSsh.ssh.resumeOnly, undefined)

  // Обычная SSH-вкладка не превращается в tmux
  const ordinary = {
    tabId: 'ssh', pid: null, ssh: { connectionId: 'workspace', persistence: 'off' },
    term: { focus() {} },
  }
  assert.equal(isNamedTmuxTab(ordinary), false)
  resumeSessionRow({ tabId: 'ssh' }, {
    tabs: [ordinary],
    switchTo: () => {},
    connectSshTab: () => { connects++ },
  })
  assert.equal(connects, 1)
  assert.notEqual(ordinary.ssh.resumeOnly, true)
  assert.notEqual(ordinary.ssh.persistence, 'tmux')

  // Локальная вкладка — только переключение/фокус
  let focused = 0
  resumeSessionRow({ tabId: 'local' }, {
    tabs: [local],
    switchTo: () => { switched++ },
    connectSshTab: () => { connects++ },
    focusTerminal: () => { focused++ },
  })
  assert.equal(focused, 1)

  // Повторный клик во время _sshConnecting не запускает вторую попытку
  const connecting = {
    tabId: 'c', pid: null, _sshConnecting: true,
    ssh: { connectionId: 'workspace', persistence: 'tmux', sessionName: 'desk' },
    term: { focus() {} },
  }
  let connectCalls = 0
  resumeSessionRow({ tabId: 'c' }, {
    tabs: [connecting],
    switchTo: () => { switched++ },
    connectSshTab: () => { connectCalls++ },
  })
  assert.equal(connectCalls, 0)
  assert.equal(connecting.ssh.resumeOnly, true)

  // Одинаковые имена на двух серверах не смешиваются
  const host2 = { id: 'other', label: 'Рабочий' }
  const t1 = { tabId: 't1', pid: null, ssh: { connectionId: 'workspace', persistence: 'tmux', sessionName: 'desk' }, term: { focus() {} } }
  const t2 = { tabId: 't2', pid: null, ssh: { connectionId: 'other', persistence: 'tmux', sessionName: 'desk' }, term: { focus() {} } }
  const rows = buildSessionRows({
    tabs: [t1, t2],
    active: null,
    connections: [host, host2],
    discovered: new Map([['workspace', [{ name: 'desk', attached: 0 }]], ['other', [{ name: 'desk', attached: 0 }]]]),
    agentLabels: {},
  })
  assert.equal(rows.filter(r => r.title === 'desk').length, 2)
  const switchedIds = []
  resumeSessionRow({ tabId: 't2' }, {
    tabs: [t1, t2],
    switchTo: idx => { switchedIds.push([t1, t2][idx].tabId) },
    connectSshTab: () => {},
  })
  assert.deepEqual(switchedIds, ['t2'])
})

test('S3: disappeared tab refreshes list and does not connect or create anything', () => {
  const notices = []
  let refreshed = 0
  let connected = 0
  const result = resumeSessionRow({ tabId: 'gone', connectionId: 'workspace', sessionName: 'desk' }, {
    tabs: [],
    switchTo: () => { throw new Error('must not switch') },
    connectSshTab: () => { connected++ },
    connectSsh: () => { connected++ },
    notify: m => notices.push(m),
    refreshList: () => { refreshed++ },
  })
  assert.equal(result.action, 'missing')
  assert.equal(connected, 0)
  assert.equal(refreshed, 1)
  assert.ok(notices.length > 0)
})

test('resume targets exactly an existing name and does not create, detach or edit server config', () => {
  const attach = buildRemoteAttachCommand({ sessionName: 'desk', socketName: 'test' })
  assert.match(attach, /tmux -u -L test attach-session -t =desk/)
  assert.doesNotMatch(attach, /new-session|detach|source-file/)
  assert.throws(() => buildRemoteAttachCommand({ sessionName: '' }), /некорректное/i)
  assert.match(buildRemoteInitCommand({ persistence: 'tmux', sessionName: 'desk' }), /new-session -A -D/)
})

test('missing exact remote session is never created nor resolved to a prefix match', async t => {
  if (process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux not installed')
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'etty-tmux-'))
  const socket = 'etty-check-' + randomBytes(4).toString('hex')
  const env = { ...process.env, TMUX_TMPDIR: dir }
  delete env.TMUX
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8' })
  t.after(async () => { try { tmux('kill-server') } catch {} await rm(dir, { recursive: true, force: true }) })
  tmux('-f','/dev/null','new-session','-d','-s','desktop','/bin/sh')
  const cmd = buildRemoteAttachCommand({ sessionName: 'desk', socketName: socket })
  const result = spawnSync('/bin/sh', ['-c', cmd], { env, encoding: 'utf8', timeout: 3000 })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /can't find session|no sessions/i)
  assert.equal(tmux('list-sessions','-F','#{session_name}').trim(), 'desktop')
})

test('real tmux permits two attached clients and keeps the existing session intact', async t => {
  if (process.platform === 'win32' || spawnSync('tmux', ['-V']).status !== 0) return t.skip('tmux not installed')
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'etty-tmux-'))
  const socket = 'etty-check-' + randomBytes(4).toString('hex')
  const env = { ...process.env, HOME: dir, TMUX_TMPDIR: dir, TERM: 'xterm-256color' }
  delete env.TMUX
  const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { env, encoding: 'utf8' })
  const clients = []
  t.after(async () => {
    clients.forEach(client => { try { client.kill() } catch {} })
    try { tmux('kill-server') } catch {}
    await rm(dir, { recursive: true, force: true })
  })
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'desk', '/bin/sh')
  // node-pty exposes a CommonJS API; avoid the synthetic ESM namespace,
  // which can be empty with this package/Node combination inside node:test.
  const { spawn } = createRequire(import.meta.url)('node-pty')
  const command = buildRemoteAttachCommand({ sessionName: 'desk', socketName: socket })
  for (const target of [1, 2]) {
    const client = spawn('/bin/sh', ['-c', command], { cwd: dir, env, cols: 80, rows: 24 })
    clients.push(client)
    let total = 0
    for (let attempt = 0; attempt < 50; attempt++) {
      total = Number(tmux('display-message', '-p', '-t', 'desk', '#{session_attached}').trim())
      if (total === target) break
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    assert.equal(total, target)
  }
  assert.equal(tmux('list-sessions', '-F', '#{session_name}').trim(), 'desk')
})

test('done goes to ready group with distinct label; auth waits only high; medium self-report is listed but not attention', () => {
  const now = 10000
  const value = overrides => ({
    agentId: 'codex', source: 'process', identityConfidence: 'high', phase: 'done',
    phaseSource: 'osc7501', confidence: 'high', phaseObservedAt: 9000, observedAt: 9500,
    connected: true, since: 9000, stale: false, generation: 1, ...overrides
  })
  assert.equal(PHASE_LABELS.done, 'Результат готов')
  assert.equal(PHASE_LABELS.auth, 'Требуется вход')
  const rows = buildSessionRows({
    tabs: [
      { ...local, tabId: 'done', pid: 101 },
      { ...local, tabId: 'auth', pid: 102 },
      { ...local, tabId: 'ssh-medium', pid: 103, ssh: { connectionId: host.id, persistence: 'off' }, remoteCwd: '/srv' }
    ],
    active: null, connections: [host], discovered: new Map(), agentLabels: { codex: 'Codex' },
    observed: {
      done: value({}),
      auth: value({ phase: 'auth' }),
      'ssh-medium': value({ source: 'osc7501', identityConfidence: 'medium', phase: 'auth', confidence: 'medium' })
    },
    now
  })
  const byId = Object.fromEntries(rows.map(r => [r.tabId, r]))
  assert.equal(sessionGroup(byId.done), 'ready')
  assert.equal(byId.done.agent, 'Codex')
  assert.equal(sessionGroup(byId.auth), 'attention')
  assert.equal(needsAttention(byId.auth.agentState), true)
  assert.equal(sessionGroup(byId["ssh-medium"]), 'other')
  assert.equal(needsAttention(byId["ssh-medium"].agentState), false)
  assert.equal(byId["ssh-medium"].agent, 'Codex')
  // Search finds phase, source and self-report marker; medium remains in the general list.
  assert.equal(filterSessionRows(rows, 'результат готов')[0].tabId, 'done')
  assert.equal(filterSessionRows(rows, 'osc 7501').length, 3)
  assert.equal(filterSessionRows(rows, 'со слов cli')[0].tabId, 'ssh-medium')
  assert.equal(filterSessionRows(rows, 'требуется вход').some(r => r.tabId === 'ssh-medium'), true)
  assert.equal(filterSessionRows(rows, 'требуется вход').some(r => r.tabId === 'auth'), true)
})

test('two live clients remain navigable, selected agent alone is not observed',()=>{
 const rows=buildSessionRows({tabs:[tab,{...tab,tabId:'two',pid:200}],active:tab,connections:[host],discovered:new Map(),
   agentLabels:{codex:'Codex'}})
 assert.equal(rows.length,2)
 assert.equal(rows[0].agent,'')
 assert.equal(rows[0].selectedAgent,'Codex')
 assert.equal(rows[1].tabId,'two')
})
