import test from 'node:test'
import assert from 'node:assert/strict'
import {AgentMonitor} from '../../renderer/features/sessions/agent-monitor.js'

test('late responses cannot affect reused PID, background title triggers bounded request, cleanup',async()=>{
  let resolve, requests=0, published=0
  const monitor=new AgentMonitor({api:{ptyAgentProcesses:()=>{requests++;return new Promise(r=>resolve=r)}},bus:{emit(){published++}},store:{set(){}},candidates:()=>[{id:'codex',bases:['codex']}]})
  const tab={tabId:'one',pid:1}
  try {
    monitor.attach(tab);clearTimeout(monitor.timer);monitor.timer=null
    const old=monitor.probe()
    monitor.attach(tab)
    resolve([{pid:1,tabId:'one',command:'codex'}]);await old
    assert.equal(monitor.snapshot().one.agentId,undefined)
    clearTimeout(monitor.timer);monitor.timer=null
    const next=monitor.probe()
    resolve([{pid:1,tabId:'one',command:'codex'}]);await next
    assert.equal(monitor.snapshot().one.agentId,'codex')
    assert.equal(monitor.history.length,1)
    const previous=published
    for(let i=0;i<10000;i++)monitor.data(tab,'plain text Codex permission')
    assert.equal(published,previous)
    monitor.data(tab,'\x1b]2;');monitor.data(tab,'PRIVATE_MARKER\x07')
    assert.equal(monitor.pending.size,1)
    assert.ok(!JSON.stringify(monitor.history).includes('PRIVATE_MARKER'))
    assert.equal(requests,2)
    monitor.remove(tab)
    assert.equal(monitor.records.size,0);assert.equal(monitor.pending.size,0)
    assert.equal(monitor.timer,null)
    for(let i=0;i<30;i++){monitor.attach({tabId:String(i),pid:i+2});monitor.remove([...monitor.records.keys()][0])}
    assert.equal(monitor.records.size,0);assert.equal(monitor.expiry,null)
  }finally{monitor.destroy()}
})

test('verified phase requires independent matching process, does not renew with process polling, history bounded',async()=>{
 let now=100
 const monitor=new AgentMonitor({api:{},bus:{emit(){}},store:{set(){}},clock:()=>now,candidates:()=>[],
   classify:t=>t==='SYNTHETIC_RULE'?{agentId:'codex',phase:'question',confidence:'high'}:null})
 const tab={tabId:'a',pid:9}
 try {
   monitor.attach(tab)
   const record=monitor.records.get(tab)
   monitor.update(record,'claude','process')
   monitor.data(tab,'\x1b]2;SYNTHETIC_RULE\x07')
   assert.equal(monitor.snapshot().a.phase,'unknown')
   monitor.update(record,'codex','process')
   monitor.data(tab,'\x1b]2;SYNTHETIC_RULE\x07')
   assert.equal(monitor.snapshot().a.phase,'unknown') // title alone cannot promote
   monitor.update(record,'codex','process')
   assert.equal(monitor.snapshot().a.phase,'question')
   now+=120001;monitor.update(record,'codex','process')
   assert.equal(monitor.snapshot().a.phase,'unknown')
   for(let i=0;i<110;i++){now++;monitor.update(record,i%2?'codex':'claude','process')}
   assert.equal(monitor.history.length,100)
   assert.ok(!JSON.stringify(monitor.history).includes('SYNTHETIC_RULE'))
   monitor.clearHistory();assert.equal(monitor.history.length,0)
 }finally{monitor.destroy()}
})

const ST = '\x1b\\'
const report = (body, end = ST) => '\x1b]7501;' + body + end
const cands = [{ id: 'codex', bases: ['codex'] }, { id: 'claude', bases: ['claude'] }]

function fixtureLocal(t, { classify = () => null } = {}) {
  let now = 1000
  let rows = []
  let apiCalls = 0
  let published = null
  const busEvents = []
  const monitor = new AgentMonitor({
    api: { ptyAgentProcesses: async () => { apiCalls++; return rows } },
    bus: { emit(topic, value) { busEvents.push(topic); if (topic === 'agents.observed') published = value } },
    store: { set() {} }, clock: () => now, candidates: () => cands, classify
  })
  t.after(() => monitor.destroy())
  const tab = { tabId: 'one', pid: 1 }
  const attach = target => {
    monitor.attach(target)
    clearTimeout(monitor.timer); monitor.timer = null
    monitor.pending.clear()
  }
  const probe = async result => {
    if (result !== undefined) rows = result
    clearTimeout(monitor.timer); monitor.timer = null
    for (const record of monitor.records.values()) monitor.pending.add(record)
    await monitor.probe()
    clearTimeout(monitor.timer); monitor.timer = null
  }
  const advance = ms => { now += ms }
  return {
    monitor, tab, attach, probe, advance, busEvents,
    get now() { return now }, get published() { return published }, get apiCalls() { return apiCalls },
    setRows: value => { rows = value },
    feed: (data, target = tab) => monitor.data(target, data),
    snap: (target = tab) => monitor.snapshot()[target.tabId],
    rowsSnapshot: () => monitor.snapshot()
  }
}

test('OSC 7501 local phases/transitions/history; clear removes signal without stale title; privacy', async t => {
  const classify = title => title === 'SYNTHETIC_PHASE' ? { agentId: 'codex', phase: 'question', confidence: 'high' } : null
  const f = fixtureLocal(t, { classify })
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().agentId, 'codex')
  assert.equal(f.snap().phase, 'unknown')

  let prevPhase = 'unknown'
  for (const [body, phase] of [
    ['state=working:app=codex', 'working'],
    ['state=blocked:kind=question:app=codex', 'question'],
    ['state=blocked:kind=permission:app=codex', 'approval'],
    ['state=blocked:kind=auth:app=codex', 'auth'],
    ['state=blocked:app=codex', 'attention'],
    ['state=blocked:kind=unknown:app=codex', 'attention'],
    ['state=working:app=codex', 'working'],
    ['state=done:app=codex', 'done'],
    ['state=idle:app=codex', 'ready'],
    ['state=error:app=codex', 'error']
  ]) {
    f.advance(10)
    const at = f.now
    const historyLength = f.monitor.history.length
    const since = f.snap().since
    f.feed(report(body))
    const s = f.snap()
    assert.equal(s.phase, phase, body)
    assert.equal(s.phaseSource, 'osc7501')
    assert.equal(s.confidence, 'high')
    assert.equal(s.identityConfidence, 'high')
    assert.equal(s.source, 'process')
    assert.equal(s.phaseObservedAt, at)
    if (phase !== prevPhase) {
      assert.equal(f.monitor.history.length, historyLength + 1, body)
      const entry = f.monitor.history.at(-1)
      assert.equal(entry.phase, phase)
      assert.equal(entry.phaseSource, 'osc7501')
      assert.equal(entry.confidence, 'high')
      assert.equal(entry.at, at)
      assert.equal(entry.tabId, 'one')
      assert.equal(typeof entry.generation, 'number')
      assert.equal(Object.keys(entry).sort().join(','), 'agentId,at,confidence,generation,phase,phaseSource,source,tabId')
      assert.notEqual(s.since, since)
    } else {
      assert.equal(f.monitor.history.length, historyLength)
      assert.equal(s.since, since)
    }
    prevPhase = phase
  }
  // since changes only on real transition
  const prevSince = f.snap().since
  f.advance(5)
  f.feed(report('state=error:app=codex'))
  assert.equal(f.snap().since, prevSince)
  assert.equal(f.monitor.history.length, 10)

  // Title signal present, then clear must not revive the stale title
  f.advance(5)
  f.feed('\x1b]2;SYNTHETIC_PHASE\x07')
  assert.equal(f.snap().phase, 'error') // OSC 7501 has priority, title doesn't reset it
  const beforeClear = f.monitor.history.length
  f.advance(5)
  f.feed(report('state=clear'))
  assert.equal(f.snap().agentId, 'codex')
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().phaseSource, 'none')
  assert.equal(f.snap().phaseObservedAt, null)
  assert.ok(f.monitor.history.length > beforeClear)
  // Ordinary title cannot promote now
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'unknown')

  // Foreign/missing app drops prior phase without assigning another identity
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'question')
  f.feed(report('state=blocked:kind=question:app=unknown'))
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().agentId, 'codex')
  f.feed(report('state=blocked:kind=question'))
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().agentId, 'codex')

  // Privacy: msg/title values never appear in model/history/published or state
  const secret = Buffer.from('PRIVATE_MARKER_7501').toString('base64')
  const title = Buffer.from('TITLE_PRIVATE_7501').toString('base64')
  f.feed(report(`title=${title}:app=codex:msg=${secret}:state=blocked:kind=question`))
  assert.equal(f.snap().phase, 'question')
  const recordState = JSON.stringify([...f.monitor.records.values()].map(r => ({
    parser: r.parser, oscSignal: r.oscSignal, titleSignal: r.titleSignal, value: r.value
  })))
  const derived = recordState + JSON.stringify(f.rowsSnapshot()) + JSON.stringify(f.monitor.history) + JSON.stringify(f.published)
  assert.equal(derived.includes('PRIVATE_MARKER_7501'), false)
  assert.equal(derived.includes('TITLE_PRIVATE_7501'), false)
  assert.equal(derived.includes(secret), false)
  assert.equal(derived.includes(title), false)
  // Unfinished sensitive value also leaves no marker in monitor state
  f.feed('\x1b]7501;state=blocked:app=codex:kind=question:msg=' + secret)
  const midState = JSON.stringify([...f.monitor.records.values()].map(r => r.parser))
  assert.equal(midState.includes(secret), false)
  assert.equal(midState.includes('PRIVATE_MARKER_7501'), false)
  f.feed('\x07')

  // Nested id records are ignored and do not affect root state
  f.feed(report('state=working:app=codex:id=child'))
  f.feed(report('state=clear:id=child'))
  f.feed(report('state=clear:id='))
  assert.equal(f.snap().phase, 'question')
})

test('OSC report before probe stays pending; positive shell/mismatch drops signal; failed probe does not extend TTL', async t => {
  const f = fixtureLocal(t)
  const tab = { tabId: 'two', pid: 2 }
  f.attach(tab)
  const reportAt = f.now
  f.feed(report('state=blocked:kind=question:app=codex'), tab)
  assert.equal(f.snap(tab).agentId, undefined)
  assert.equal(f.snap(tab).phase ?? 'unknown', 'unknown')
  assert.equal(f.monitor.pending.size, 1)
  await f.probe([{ pid: 2, tabId: 'two', command: 'codex' }])
  assert.equal(f.snap(tab).agentId, 'codex')
  assert.equal(f.snap(tab).phase, 'question')
  assert.equal(f.snap(tab).phaseObservedAt, reportAt)
  const entry = f.monitor.history.at(-1)
  assert.equal(entry.at, reportAt)
  assert.equal(entry.phaseSource, 'osc7501')

  // Verified different process: keep name, drop disputed phase
  f.advance(10)
  f.feed(report('state=blocked:kind=question:app=codex'), tab)
  await f.probe([{ pid: 2, tabId: 'two', command: 'claude' }])
  assert.equal(f.snap(tab).agentId, 'claude')
  assert.equal(f.snap(tab).phase, 'unknown')
  // Old codex report cannot revive after same-name CLI restarts
  await f.probe([{ pid: 2, tabId: 'two', command: 'codex' }])
  assert.equal(f.snap(tab).agentId, 'codex')
  assert.equal(f.snap(tab).phase, 'unknown')

  // Pending report then positive shell result drops phase; failed probe does not.
  const g = fixtureLocal(t)
  const tabG = { tabId: 'three', pid: 3 }
  g.attach(tabG)
  g.feed(report('state=blocked:kind=question:app=codex'), tabG)
  await g.probe([{ pid: 3, tabId: 'three', command: 'zsh' }])
  assert.equal(g.snap(tabG).agentId ?? null, null)
  assert.equal(g.snap(tabG).phase, 'unknown')
  g.monitor.oscSignal = null
  // New report, then probe failure, then TTL expiry: signal removed until next report.
  g.feed(report('state=blocked:kind=question:app=codex'), tabG)
  const failedAt = g.now
  // Set mock api to throw for this probe
  g.monitor.api = { ptyAgentProcesses: async () => { throw new Error('synthetic probe failure') } }
  g.monitor.pending.add(g.monitor.records.get(tabG))
  clearTimeout(g.monitor.timer); g.monitor.timer = null
  await g.monitor.probe()
  clearTimeout(g.monitor.timer); g.monitor.timer = null
  assert.equal(g.snap(tabG).phase, 'unknown')
  // Simulate confirmed process at failedAt then failed later checks: observedAt must not extend
  g.monitor.update(g.monitor.records.get(tabG), 'codex', 'process', false, failedAt)
  assert.equal(g.snap(tabG).phase, 'question')
  g.advance(120000)
  assert.equal(g.snap(tabG).phase, 'unknown')
  assert.equal(g.snap(tabG).stale, true)
  assert.equal(g.monitor.records.get(tabG).oscSignal, null)
  // Success after TTL does not revive the old signal
  g.monitor.api = { ptyAgentProcesses: async () => [{ pid: 3, tabId: 'three', command: 'codex' }] }
  await g.probe([{ pid: 3, tabId: 'three', command: 'codex' }])
  assert.equal(g.snap(tabG).agentId, 'codex')
  assert.equal(g.snap(tabG).phase, 'unknown')
  g.feed(report('state=working:app=codex'), tabG)
  assert.equal(g.snap(tabG).phase, 'working')
})

test('OSC local TTL keeps phase on fresh rechecks without replacing event time; clears signal at deadline; bounded timer', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  const eventAt = f.now
  f.feed(report('state=blocked:kind=permission:app=codex'))
  assert.equal(f.snap().phase, 'approval')
  assert.equal(f.snap().phaseObservedAt, eventAt)
  f.advance(60000)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'approval')
  assert.equal(f.snap().phaseObservedAt, eventAt) // not replaced with probe time
  const observedAt = f.snap().observedAt
  assert.equal(observedAt, eventAt + 60000)
  f.advance(119999)
  assert.equal(f.snap().phase, 'approval')
  f.advance(1)
  // At observedAt + TTL the signal is removed and phase does not revive on next probe.
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().phaseObservedAt, null)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'unknown')
  f.feed(report('state=done:app=codex'))
  assert.equal(f.snap().phase, 'done')
})

test('OSC 133 A/C live ordering, repeat A, absence of A, RIS, same-packet boundary → blocked, tab independence', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  // No A required: direct report works
  f.feed(report('state=working:app=codex'))
  assert.equal(f.snap().phase, 'working')
  // A → C → blocked in one packet: boundaries clear in order, report waits for a fresh match.
  f.advance(10)
  f.feed('\x1b]133;A\x07\x1b]133;C\x07' + report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'inactive')
  assert.equal(f.snap().agentId ?? null, null)
  assert.equal(f.snap().source, 'shell')
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'question')
  assert.equal(f.snap().agentId, 'codex')
  // C without A with the verified process keeps blocked in stream order.
  f.feed('\x1b]133;C\x07' + report('state=blocked:kind=permission:app=codex'))
  assert.equal(f.snap().phase, 'approval')
  // Repeat A clears signal and shell identity wins
  f.feed('\x1b]133;A\x07')
  assert.equal(f.snap().phase, 'inactive')
  assert.equal(f.snap().agentId ?? null, null)
  assert.equal(f.snap().source, 'shell')
  // New report after A needs fresh process match (probe returns agent)
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'inactive')
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'question')
  // RIS outside strings resets 7501/title signal, keeps verified identity
  f.feed('\x1bc')
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().phaseSource, 'none')
  assert.equal(f.snap().agentId, 'codex')
  // RIS inside OSC is not a reset and discards that frame
  f.feed('\x1b]7501;state=done\x1bc:app=codex\x07')
  assert.equal(f.snap().phase, 'unknown')
  // Clear removes signal; tab switching/another tab does not clear state
  f.feed(report('state=done:app=codex'))
  assert.equal(f.snap().phase, 'done')
  const second = { tabId: 'second', pid: 9 }
  f.attach(second)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }, { pid: 9, tabId: 'second', command: 'claude' }])
  assert.equal(f.snap().phase, 'done')
  f.feed(report('state=blocked:kind=auth:app=claude'), second)
  assert.equal(f.snap(second).phase, 'auth')
})

test('old owner/report cannot revive on re-attach/reconnect or reused PID; identical repeats do not invalidate in-flight', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.feed('\x1b]7501;state=blocked:kind=question:app=codex')
  // Reattach discards old fragment; completing it on new parser does nothing.
  f.attach(f.tab)
  f.feed('\x07')
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'unknown')
  // New report works; identical repeats keep revision/history and in-flight probe valid.
  f.feed(report('state=blocked:kind=question:app=codex'))
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  const record = f.monitor.records.get(f.tab)
  const revision = record.revision
  const historyLength = f.monitor.history.length
  let resolveProbe
  f.monitor.api = { ptyAgentProcesses: () => new Promise(r => { resolveProbe = r }) }
  f.monitor.pending.add(record)
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  const inFlight = f.monitor.probe()
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(record.revision, revision)
  assert.equal(f.monitor.history.length, historyLength)
  resolveProbe([{ pid: 1, tabId: 'one', command: 'codex' }])
  await inFlight
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  assert.equal(f.snap().phase, 'question')
  // Changed report bumps revision and invalidates an older in-flight check.
  resolveProbe = null
  f.monitor.api = { ptyAgentProcesses: () => new Promise(r => { resolveProbe = r }) }
  f.monitor.pending.add(record)
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  const oldProbe = f.monitor.probe()
  f.feed(report('state=done:app=codex'))
  resolveProbe([{ pid: 1, tabId: 'one', command: 'codex' }])
  await oldProbe
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  assert.equal(f.snap().phase, 'done')
  // PID replacement / process change clears signal; old report does not revive.
  f.monitor.records.delete(f.tab)
  f.tab.pid = 77
  f.attach(f.tab)
  f.monitor.api = { ptyAgentProcesses: async () => [{ pid: 77, tabId: 'one', command: 'claude' }] }
  f.feed(report('state=blocked:kind=question:app=codex'))
  await f.probe([{ pid: 77, tabId: 'one', command: 'claude' }])
  assert.equal(f.snap().agentId, 'claude')
  assert.equal(f.snap().phase, 'unknown')
})

test('direct SSH off: self-reported temporary name/phase medium, «со слов CLI» basis fields, clear/TTL/reconnect, no process check', async t => {
  const f = fixtureLocal(t)
  const host = { id: 'h1', host: 'example.invalid', user: 'qa', tmuxSocket: 'isolated' }
  const tab = { tabId: 'ssh', pid: 5, ssh: { connectionId: 'h1', persistence: 'off' } }
  f.attach(tab)
  assert.equal(f.apiCalls, 0)
  f.feed(report('state=blocked:kind=question:app=codex'), tab)
  let s = f.snap(tab)
  assert.equal(s.agentId, 'codex')
  assert.equal(s.source, 'osc7501')
  assert.equal(s.identityConfidence, 'medium')
  assert.equal(s.phase, 'question')
  assert.equal(s.phaseSource, 'osc7501')
  assert.equal(s.confidence, 'medium')
  const entry = f.monitor.history.at(-1)
  assert.equal(entry.source, 'osc7501')
  assert.equal(entry.phaseSource, 'osc7501')
  assert.equal(entry.confidence, 'medium')
  assert.equal(f.apiCalls, 0)
  // local process ssh is never consulted; no attention queue for medium
  f.monitor.refresh([tab])
  assert.equal(f.apiCalls, 0)
  assert.equal(f.monitor.pending.size, 0)
  // Foreign/missing app clears name and phase
  f.feed(report('state=blocked:kind=question:app=unknown'), tab)
  assert.equal(f.snap(tab).agentId ?? null, null)
  assert.equal(f.snap(tab).phase, 'unknown')
  // Clear with msg/title presence works
  f.feed(report(`state=blocked:kind=auth:app=codex:msg=${Buffer.from('secret').toString('base64')}`), tab)
  assert.equal(f.snap(tab).phase, 'auth')
  f.feed(report('state=clear'), tab)
  assert.equal(f.snap(tab).agentId ?? null, null)
  // TTL 30 s from report, then remove name/phase/badge
  f.feed(report('state=blocked:kind=question:app=codex'), tab)
  const reportAt = f.now
  assert.equal(f.snap(tab).agentId, 'codex')
  f.advance(29999)
  assert.equal(f.snap(tab).agentId, 'codex')
  f.advance(1)
  assert.equal(f.snap(tab).agentId ?? null, null)
  assert.equal(f.snap(tab).phase, 'unknown')
  assert.equal(f.monitor.history.at(-1).tabId, 'ssh')
  assert.equal(f.monitor.history.at(-1).phase, 'unknown')
  assert.equal(reportAt + 30000, f.now)
  // Reconnect with same PID drops old partial/report; changing connection clears
  f.feed('\x1b]7501;state=done:app=codex', tab)
  f.attach(tab)
  f.feed(ST, tab)
  assert.equal(f.snap(tab).agentId ?? null, null)
  f.feed(report('state=done:app=codex'), tab)
  assert.equal(f.snap(tab).phase, 'done')
  tab.ssh = { connectionId: 'h2', persistence: 'off' }
  f.attach(tab)
  assert.equal(f.snap(tab).agentId ?? null, null)
  f.feed(report('state=done:app=codex'), tab)
  assert.equal(f.snap(tab).phase, 'done')
})

test('R03.6 review: agent change keeps new valid OSC signal local and direct SSH (Codex → Claude without clear)', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().agentId, 'codex')
  assert.equal(f.snap().phase, 'question')
  // New report for another app arrives before the process check observes Claude.
  f.advance(10)
  const reportAt = f.now
  f.feed(report('state=working:app=claude'))
  assert.equal(f.monitor.records.get(f.tab).oscSignal?.appId, 'claude')
  await f.probe([{ pid: 1, tabId: 'one', command: 'claude' }])
  assert.equal(f.snap().agentId, 'claude')
  assert.equal(f.snap().phase, 'working')
  assert.equal(f.snap().phaseSource, 'osc7501')
  assert.equal(f.snap().confidence, 'high')
  assert.equal(f.snap().phaseObservedAt, reportAt)
  // Direct SSH self-report also keeps the new signal on app change without clear.
  const sshTab = { tabId: 'ssh-agent-change', pid: 6, ssh: { connectionId: 'h1', persistence: 'off' } }
  f.attach(sshTab)
  f.feed(report('state=blocked:kind=question:app=codex'), sshTab)
  assert.equal(f.snap(sshTab).agentId, 'codex')
  assert.equal(f.snap(sshTab).phase, 'question')
  f.advance(10)
  f.feed(report('state=working:app=claude'), sshTab)
  assert.equal(f.snap(sshTab).agentId, 'claude')
  assert.equal(f.snap(sshTab).phase, 'working')
  assert.equal(f.snap(sshTab).phaseSource, 'osc7501')
  assert.equal(f.snap(sshTab).confidence, 'medium')
})

test('R03.6 review: late process check cannot revive expired OSC signal before updating observedAt', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'question')
  const record = f.monitor.records.get(f.tab)
  const observedBefore = record.value.observedAt
  let resolveProbe
  f.monitor.api = { ptyAgentProcesses: () => new Promise(r => { resolveProbe = r }) }
  f.advance(120000) // started before the deadline
  f.monitor.pending.add(record)
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  const late = f.monitor.probe()
  f.advance(1) // now at observedBefore + LOCAL_TTL (deadline reached)
  resolveProbe([{ pid: 1, tabId: 'one', command: 'codex' }])
  await late
  clearTimeout(f.monitor.timer); f.monitor.timer = null
  assert.equal(record.oscSignal, null)
  assert.equal(f.snap().phase, 'unknown')
  assert.equal(f.snap().phaseObservedAt, null)
  assert.equal(record.value.observedAt > observedBefore, true)
})

test('R03.6 review: fresh pending OSC signal survives TTL expiry of previous process observation', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.advance(120001) // previous process observation is now expired
  const reportAt = f.now
  f.feed(report('state=blocked:kind=question:app=codex'))
  const record = f.monitor.records.get(f.tab)
  assert.equal(record.oscSignal?.appId, 'codex')
  // A snapshot/publish before the pending probe must not prune the fresh signal.
  assert.notEqual(f.snap().phase, 'question')
  assert.equal(record.oscSignal?.appId, 'codex')
  f.monitor.api = { ptyAgentProcesses: async () => [{ pid: 1, tabId: 'one', command: 'codex' }] }
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'question')
  assert.equal(f.snap().phaseSource, 'osc7501')
  assert.equal(f.snap().phaseObservedAt, reportAt)
})

test('R03.6 review: repeated identical OSC report after TTL without snapshot/publish becomes a fresh pending signal', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'question')
  const record = f.monitor.records.get(f.tab)
  const observedAt = record.value.observedAt
  // No snapshot/publish between crossing the deadline and receiving the repeat.
  f.advance(120001)
  const reportAt = f.now
  assert.equal(reportAt > observedAt + 120000, true)
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(record.oscSignal?.at, reportAt)
  assert.equal(record.oscConfirmed, false)
  assert.equal(f.monitor.pending.size, 1)
  // Pending state must not display the old confirmed phase before the probe.
  assert.notEqual(f.snap().phase, 'question')
  assert.equal(record.oscSignal?.at, reportAt)
  f.monitor.api = { ptyAgentProcesses: async () => [{ pid: 1, tabId: 'one', command: 'codex' }] }
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'question')
  assert.equal(f.snap().phaseSource, 'osc7501')
  assert.equal(f.snap().phaseObservedAt, reportAt)
  assert.equal(record.oscConfirmed, true)
})

test('R03.6 review: exact TTL boundary expires old OSC signal; one tick before stays confirmed', async t => {
  const f = fixtureLocal(t)
  f.attach(f.tab)
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(f.snap().phase, 'question')
  const record = f.monitor.records.get(f.tab)
  const observedAt = record.value.observedAt
  f.advance(119999) // one tick before the exact deadline
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(record.oscConfirmed, true)
  assert.equal(f.snap().phase, 'question')
  assert.equal(record.oscSignal?.at, observedAt + 119999)
  f.advance(1) // exact observedAt + TTL deadline, no snapshot/publish in between
  const reportAt = f.now
  assert.equal(reportAt, observedAt + 120000)
  f.feed(report('state=blocked:kind=question:app=codex'))
  assert.equal(record.oscSignal?.at, reportAt)
  assert.equal(record.oscConfirmed, false)
  assert.equal(f.monitor.pending.size, 1)
  assert.notEqual(f.snap().phase, 'question')
  f.monitor.api = { ptyAgentProcesses: async () => [{ pid: 1, tabId: 'one', command: 'codex' }] }
  await f.probe([{ pid: 1, tabId: 'one', command: 'codex' }])
  assert.equal(f.snap().phase, 'question')
  assert.equal(f.snap().phaseObservedAt, reportAt)
})
