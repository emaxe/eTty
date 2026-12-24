import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentTitleParser } from '../../renderer/features/terminal/agent-title.js'

test('OSC 0/2 only; every split and single-character chunks', () => {
  const data = 'ordinary Codex permission\x07\x1b]0;alpha\x07\x1b]2;beta\x1b\\\x9d2;\x9c'
  for (let i=0; i<=data.length; i++) {
    const seen=[]; const p=new AgentTitleParser(v=>seen.push(v))
    p.feed(data.slice(0,i)); p.feed(data.slice(i))
    assert.deepEqual(seen,['alpha','beta',''])
  }
  const seen=[]; const p=new AgentTitleParser(v=>seen.push(v))
  for (const c of data) p.feed(c)
  assert.deepEqual(seen,['alpha','beta',''])
})
test('other OSC, DCS, APC, PM, SOS, cancelled and oversize strings are ignored', () => {
  const seen=[]; const p=new AgentTitleParser(v=>seen.push(v),8)
  p.feed('\x1b]52;\x1b]2;bad\x07\x1bP\x1b]2;bad\x07\x1b\\')
  for(const type of ['_','^','X']) p.feed('\x1b'+type+'\x1b]2;bad\x07\x1b\\')
  p.feed('\x1b]2;0123456789\x07\x1b]2;cancel\x18\x1b]2;also\x1a')
  p.feed('\x1b]2;ok\x07')
  assert.deepEqual(seen,['ok'])
  p.feed('\x1b]2;'+'x'.repeat(100000)); assert.equal(p.body,'')
  p.reset(); p.feed('\x07'); assert.deepEqual(seen,['ok'])
})
test('0 → 7501 report → 2 in one line and every split keeps titles only', () => {
  const data = '\x1b]0;alpha\x07\x1b]7501;state=blocked:app=codex:kind=question\x07\x1b]2;beta\x1b\\'
  for (let i=0; i<=data.length; i++) {
    const seen=[]; const p=new AgentTitleParser(v=>seen.push(v))
    p.feed(data.slice(0,i)); p.feed(data.slice(i))
    assert.deepEqual(seen,['alpha','beta'])
  }
  const seen=[]; const p=new AgentTitleParser(v=>seen.push(v))
  for (const c of data) p.feed(c)
  assert.deepEqual(seen,['alpha','beta'])
  assert.equal(p.body,'')
})
test('RIS outside strings resets; nested ESC inside strings is ignored; BEL inside DCS does not end it', () => {
  const seen=[]; const p=new AgentTitleParser(v=>seen.push(v))
  p.feed('\x1b]2;one\x07\x1bc\x1b]2;two\x07')
  assert.deepEqual(seen,['one','two'])
  p.feed('\x1bP inner\x07\x1b]2;bad\x07 tail\x1b\\\x1b]2;ok\x07')
  assert.deepEqual(seen,['one','two','ok'])
  p.feed('\x1b]2;bad\x1bX\x07\x1b]2;ok2\x07')
  assert.deepEqual(seen,['one','two','ok','ok2'])
})
