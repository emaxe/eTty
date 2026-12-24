import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {parseAgentMetadata,mergeAgentMetadata,TMUX_AGENT_LIST_SCRIPT,parseAgentList,TMUX_AGENT_STATE_SCRIPT,parseAgentState,beginTmuxObservation} from '../ssh/tmux-agent-metadata.js'

test('strict identity, private/malformed titles cannot suppress process identity or inject another record', () => {
  const identity = '$1 @2 %3 1 1 0 123 desk codex '
  const expected = { sessionId: '$1', windowId: '@2', paneId: '%3', createdAt: 123000, name: 'desk', command: 'codex' }
  for (const title of [Buffer.from('synthetic private title\n').toString('hex'), 'ff0a', '1b0a', '00', '61'.repeat(4097)]) {
    assert.deepEqual(parseAgentMetadata(Buffer.from(identity + title + '\n')), [expected])
  }
  for (const title of ['zz', 'a', '61'.repeat(4098)]) {
    assert.equal(parseAgentMetadata(Buffer.from(identity + title + '\n')).length, 0)
  }
  assert.equal(parseAgentMetadata(Buffer.from(identity + '0a')).length, 0)
  assert.equal(parseAgentMetadata(Buffer.from(identity.replace('%3','%bad') + '0a\n')).length, 0)
  const result = mergeAgentMetadata([{ name: 'desk', createdAt: 124000, currentCommand: 'codex' }], [expected], 1)
  assert.equal(result[0].agentMetadata, null)
})
test('real isolated tmux active panel, title private, no attached clients or config change', t=>{
  try{execFileSync('tmux',['-V'])}catch{t.skip('tmux unavailable');return}
  const socket='etty-r03-'+randomUUID(),tm=(...a)=>execFileSync('tmux',['-L',socket,...a],{encoding:'utf8'})
  try {
    tm('-f','/dev/null','new-session','-d','-s','desk','sleep 60')
    tm('new-session','-d','-s','other','sleep 60')
    tm('new-window','-t','desk','sleep 60')
    tm('split-window','-t','desk','sleep 60')
    const before=tm('display-message','-p','-t','desk','#{pane_id}').trim()
    const config=tm('show-options','-t','desk','set-titles')
    tm('select-pane','-t','desk','-T','R03 synthetic title')
    const rows=parseAgentList(execFileSync('sh',['-c',TMUX_AGENT_LIST_SCRIPT,'--',socket]),1)
    assert.equal(rows.length,2)
    assert.equal(rows.find(r=>r.name==='desk').agentMetadata?.paneId,before)
    assert.ok(!JSON.stringify(rows).includes('synthetic title'))
    assert.equal(tm('show-options','-t','desk','set-titles'),config)
    assert.equal(tm('list-clients').trim(),'')
    tm('select-pane','-t',tm('list-panes','-t','desk','-F','#{pane_id}').trim().split('\n').find(p=>p!==before))
    const after=parseAgentList(execFileSync('sh',['-c',TMUX_AGENT_LIST_SCRIPT,'--',socket]),2)
    assert.notEqual(after.find(r=>r.name==='desk').agentMetadata?.paneId,before)
  }finally{tm('kill-server')}
})

test('partial enrichment discards optional data while preserving valid base list',()=>{
 const base=Buffer.from('1\0'+'0\0'+'123\0'+'123\0desk\n\n1\0'+'1\0codex\0desk\n')
 const combined=Buffer.concat([base,Buffer.from('\0R03_AGENT_METADATA\0\n$1 @2 %3 1 1 0 123 desk codex incomplete')])
 const rows=parseAgentList(combined,100,true)
 assert.equal(rows.length,1);assert.equal(rows[0].name,'desk');assert.equal(rows[0].agentMetadata,null)
 assert.equal(rows[0].observedAt,100)
})

test('desktop resync attaches active-pane identity and main request order without changing base protocol', t => {
  try { execFileSync('tmux', ['-V']) } catch { t.skip('tmux unavailable'); return }
  const socket = 'etty-r03-resync-' + randomUUID()
  const tm = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' })
  try {
    tm('-f', '/dev/null', 'new-session', '-d', '-s', 'desk', 'sleep 60')
    const one = beginTmuxObservation()
    const state = parseAgentState(execFileSync('sh', ['-c', TMUX_AGENT_STATE_SCRIPT, '--', socket, 'desk']), one)
    assert.equal(state.currentCommand, 'sleep')
    assert.equal(state.agentMetadata?.paneId, tm('display-message', '-p', '-t', 'desk', '#{pane_id}').trim())
    assert.equal(state.agentMetadata.order, one.order)
    tm('split-window', '-t', 'desk', 'sleep 60')
    const two = beginTmuxObservation()
    const switched = parseAgentState(execFileSync('sh', ['-c', TMUX_AGENT_STATE_SCRIPT, '--', socket, 'desk']), two)
    assert.notEqual(switched.agentMetadata.paneId, state.agentMetadata.paneId)
    assert.ok(two.order > one.order)
    const base = parseAgentState(Buffer.from('/synthetic||bash|bash\n'), two)
    assert.equal(base.currentCommand, 'bash')
    assert.equal(base.agentMetadata, null)
  } finally { tm('kill-server') }
})
