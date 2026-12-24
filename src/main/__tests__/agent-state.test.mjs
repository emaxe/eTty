import test from 'node:test'
import assert from 'node:assert/strict'
import { observation,currentObservation,needsAttention,nextAttention,classifyTitle,PHASE_LABELS } from '../../renderer/features/sessions/agent-state.js'
test('process identity never proves a phase; arbitrary titles cannot request attention',()=>{
  const s=observation({agentId:'codex',source:'process',now:1})
  assert.equal(s.phase,'unknown'); assert.equal(needsAttention(s),false)
  for(const title of ['Codex','Claude Code','permission','waiting','error']) assert.equal(classifyTitle(title),null)
})
test('only current independent high-confidence waiting is navigable, with expiry and cyclic order',()=>{
  const a=observation({agentId:'codex',source:'process',now:100,phase:'question',phaseSource:'verified-title',confidence:'high'})
  const row=id=>({tabId:id,connected:true,agentState:currentObservation(a,100)})
  assert.equal(nextAttention([row('a'),row('b')],'a').tabId,'b')
  assert.equal(nextAttention([row('a'),row('b')],'b').tabId,'a')
  assert.equal(needsAttention(currentObservation(a,120100)),false)
  assert.equal(needsAttention(currentObservation(a,30100,true)),false)
  assert.equal(needsAttention(currentObservation({...a,connected:false},101)),false)
  assert.equal(needsAttention({...a,confidence:'medium'}),false)
  assert.equal(observation({...a,now:200,old:a}).since,100)
})
test('OSC 7501 table: done/auth labels, auth waits only at high confidence, phase source separate from identity', () => {
  assert.equal(PHASE_LABELS.done, 'Результат готов')
  assert.equal(PHASE_LABELS.auth, 'Требуется вход')
  const auth = observation({ agentId: 'codex', source: 'process', now: 100, phase: 'auth', phaseSource: 'osc7501', confidence: 'high', phaseObservedAt: 90 })
  assert.equal(auth.identityConfidence, 'high')
  assert.equal(auth.phaseSource, 'osc7501')
  assert.equal(needsAttention(currentObservation(auth, 100)), true)
  const medium = { ...auth, confidence: 'medium' }
  assert.equal(needsAttention(currentObservation(medium, 100)), false)
  const done = observation({ agentId: 'codex', source: 'process', now: 100, phase: 'done', phaseSource: 'osc7501', confidence: 'high' })
  assert.equal(needsAttention(currentObservation(done, 100)), false)
  for (const phase of ['approval', 'question', 'attention', 'auth']) {
    const s = observation({ agentId: 'codex', source: 'process', now: 100, phase, phaseSource: 'osc7501', confidence: 'high' })
    assert.equal(needsAttention(currentObservation(s, 100)), true, phase)
  }
  for (const phase of ['ready', 'working', 'done', 'error', 'unknown', 'inactive']) {
    const s = observation({ agentId: 'codex', source: 'process', now: 100, phase, phaseSource: 'osc7501', confidence: 'high' })
    assert.equal(needsAttention(currentObservation(s, 100)), false, phase)
  }
})
test('OSC local TTL follows observedAt only; fresh process rechecks keep phase alive; failure does not; fake clock boundaries', () => {
  // title keeps both deadlines: phaseObservedAt expires even with fresh observedAt
  const title = observation({ agentId: 'codex', source: 'process', now: 0, phase: 'question', phaseSource: 'title', confidence: 'high', phaseObservedAt: 0 })
  title.observedAt = 120000
  assert.equal(currentObservation(title, 120000).stale, true)
  const osc = observation({ agentId: 'codex', source: 'process', now: 1000, phase: 'blocked', phaseSource: 'osc7501', confidence: 'high', phaseObservedAt: 1000 })
  // before, at, after TTL with no successful recheck
  assert.equal(currentObservation(osc, 1000 + 120000 - 1).stale, false)
  assert.equal(currentObservation(osc, 1000 + 120000).stale, true)
  assert.equal(currentObservation(osc, 1000 + 120000 + 1).stale, true)
  // fresh observedAt extends confirmed phase; phaseObservedAt stays event time
  osc.observedAt = 1000 + 60000
  assert.equal(currentObservation(osc, 1000 + 60000 + 119000).stale, false)
  assert.equal(currentObservation(osc, 1000 + 60000 + 120000).stale, true)
  // remote self-report expires from its report time (observedAt = event)
  const remote = observation({ agentId: 'codex', source: 'osc7501', now: 500, phase: 'working', phaseSource: 'osc7501', confidence: 'medium', phaseObservedAt: 500 })
  assert.equal(currentObservation(remote, 500 + 29999, true).stale, false)
  assert.equal(currentObservation(remote, 500 + 30000, true).stale, true)
  // transition since changes only on real phase change
  const a = observation({ agentId: 'codex', source: 'process', now: 100, phase: 'working', phaseSource: 'osc7501', confidence: 'high', phaseObservedAt: 100 })
  const b = observation({ ...a, now: 200, old: a, phaseObservedAt: 200 })
  assert.equal(b.since, 100)
  const c = observation({ ...b, now: 300, old: b, phase: 'question', phaseObservedAt: 300 })
  assert.equal(c.since, 300)
})
