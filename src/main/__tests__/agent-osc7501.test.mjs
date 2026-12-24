import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AgentOscParser, OSC7501_PROBE, OSC7501_REPLY, OSC7501_MAX_FRAME } from '../../shared/agent-osc.js'

const ST = '\x1b\\'
const BEL = '\x07'
const frame = (body, end = ST) => '\x1b]7501;' + body + end
const apps = { codex: 'codex', claude: 'claude' }
const report = (body, end) => frame(body, end)

function live({ probeOnly = false, resolveApp = a => apps[a] || null } = {}) {
  const events = []
  const parser = new AgentOscParser({ onOsc: e => events.push(e), probeOnly, resolveApp })
  return { parser, events }
}

test('all states/kinds map to enum phases; key order, BEL/ST, multiple frames, char/split feeding', () => {
  const cases = [
    ['state=idle:app=codex', { state: 'idle', phase: 'ready', appId: 'codex', foreign: false }],
    ['working:app=codex'.replace('working', 'state=working'), { state: 'working', phase: 'working', appId: 'codex', foreign: false }],
    ['state=blocked:kind=permission:app=codex', { state: 'blocked', phase: 'approval', appId: 'codex', foreign: false }],
    ['app=codex:kind=question:state=blocked', { state: 'blocked', phase: 'question', appId: 'codex', foreign: false }],
    ['kind=auth:state=blocked:app=codex', { state: 'blocked', phase: 'auth', appId: 'codex', foreign: false }],
    ['state=blocked:app=codex', { state: 'blocked', phase: 'attention', appId: 'codex', foreign: false }],
    ['state=blocked:kind=other:app=codex', { state: 'blocked', phase: 'attention', appId: 'codex', foreign: false }],
    ['state=done:app=codex', { state: 'done', phase: 'done', appId: 'codex', foreign: false }],
    ['state=error:app=codex', { state: 'error', phase: 'error', appId: 'codex', foreign: false }],
    ['state=clear', { state: 'clear', phase: 'clear', appId: null, foreign: false }],
    ['state=done', { state: 'done', phase: 'done', appId: null, foreign: true }],
    ['state=done:app=unknown', { state: 'done', phase: 'done', appId: null, foreign: true }],
  ]
  const data = cases.map(([body], i) => report(body, i % 2 ? BEL : ST)).join('ordinary text')
  const expected = cases.map(([, event], i) => ({ type: 'report', ...event }))
  const whole = live(); whole.parser.feed(data)
  assert.deepEqual(whole.events, expected)
  // Every single split, including ESC before the backslash.
  for (let i = 0; i <= data.length; i++) {
    const split = live()
    split.parser.feed(data.slice(0, i)); split.parser.feed(data.slice(i))
    assert.deepEqual(split.events, expected)
  }
  const chars = live()
  for (const c of data) chars.parser.feed(c)
  assert.deepEqual(chars.events, expected)
})

test('exact probe only, before DA1 unaffected; echoes, suffix, spaces, similar ids, C1, strings and cancel', () => {
  const probe = live({ probeOnly: true })
  probe.parser.feed('\x1b]7501;?\x1b\\')
  assert.deepEqual(probe.events, [{ type: 'probe' }])
  probe.parser.feed('\x1b]7501;?\x07')
  assert.equal(probe.events.length, 2)
  for (const noise of [
    '\x1b]7501;? \x1b\\', '\x1b]7501;?x\x1b\\', '\x1b]7501; ?\x1b\\',
    '\x1b]7501;?:states=idle\x1b\\', '\x1b]7501;state=done:app=codex\x1b\\',
    '\x1b]75010;?\x1b\\', '\x1b]07501;?\x1b\\', '\x1b]7501;?\x9c',
    '\x9d7501;?\x9c', '\x1bP\x1b]7501;?\x07\x1b\\', 'ordinary ? text',
    '\x1b]7501;?\x1bX\x07', '\x1b]7501;?\x18', '\x1b]7501;?\x1a'
  ]) probe.parser.feed(noise)
  assert.equal(probe.events.length, 2)
  // Full report parser accepts no probe callback and no reply-like frame.
  const full = live()
  full.parser.feed(OSC7501_PROBE + '\x1b]7501;' + OSC7501_REPLY.slice(7))
  assert.deepEqual(full.events, [])
  assert.equal(OSC7501_REPLY.startsWith('\x1b]7501;?'), true)
  assert.equal(OSC7501_REPLY.includes('\n'), false)
  assert.equal(OSC7501_REPLY.includes('\x07'), false)
  // Request and response split in every position for probe only.
  for (const data of ['\x1b]7501;?\x1b\\', '\x1b]7501;?\x07']) {
    for (let i = 0; i <= data.length; i++) {
      const p = live({ probeOnly: true })
      p.parser.feed(data.slice(0, i)); p.parser.feed(data.slice(i))
      assert.deepEqual(p.events, [{ type: 'probe' }])
    }
  }
})

test('OSC 7501 accepts only ESC ] framing and ESC\\/BEL; C1 ST and DCS wrappers are discarded', () => {
  const { parser, events } = live()
  parser.feed('\x9d7501;state=done:app=codex\x9c')
  parser.feed('\x1b]7501;state=done:app=codex\x9c')
  parser.feed('\x1bP\x1b]7501;state=done:app=codex\x07\x1b\\')
  parser.feed('\x1b_\x1b]7501;state=done:app=codex\x07\x1b\\')
  parser.feed('\x1b^\x1b]7501;state=done:app=codex\x07\x1b\\')
  parser.feed('\x1bX\x1b]7501;state=done:app=codex\x07\x1b\\')
  assert.deepEqual(events, [])
  parser.feed(frame('state=done:app=codex'))
  assert.deepEqual(events, [{ type: 'report', state: 'done', phase: 'done', appId: 'codex', foreign: false }])
})

test('version 2 privacy: msg/title skipped streaming, status preserved, no marker stored or translated', () => {
  const privateValue = Buffer.from('SECRET_MARKER_7501').toString('base64') // U0VDUkVUX01BUktFUl83NTAx
  const titleValue = Buffer.from('TITLE_SECRET_7501').toString('base64')
  const baseline = live()
  baseline.parser.feed(report('app=codex:state=blocked:kind=question'))
  const withSecrets = live()
  const frameData = report(`title=${titleValue}:app=codex:msg=${privateValue}:state=blocked:kind=question`)
  // Every split inside the Base64 values keeps the exact status.
  for (let i = 0; i <= frameData.length; i++) {
    const p = live()
    p.parser.feed(frameData.slice(0, i)); p.parser.feed(frameData.slice(i))
    assert.deepEqual(p.events, baseline.events)
    assert.deepEqual(p.events, [{ type: 'report', state: 'blocked', phase: 'question', appId: 'codex', foreign: false }])
  }
  // Each field separately, empty values, padding and clear with msg.
  for (const body of [
    `title=${titleValue}:state=done:app=codex`,
    `msg=${privateValue}:state=done:app=codex`,
    'title=:msg=:state=done:app=codex',
    `state=clear:msg=${privateValue}`,
    `msg=${privateValue}:title=${titleValue}:state=working:app=codex`
  ]) {
    const p = live()
    p.parser.feed(report(body))
    assert.equal(p.events.length, 1)
    const serialized = JSON.stringify(p.events) + JSON.stringify(p.parser)
    assert.equal(serialized.includes('SECRET_MARKER_7501'), false)
    assert.equal(serialized.includes('TITLE_SECRET_7501'), false)
    assert.equal(serialized.includes(privateValue), false)
    assert.equal(serialized.includes(titleValue), false)
  }
  // During an unfinished long sensitive value no marker appears in parser state.
  const mid = live()
  mid.parser.feed(`\x1b]7501;state=blocked:app=codex:msg=${privateValue}`)
  assert.equal(mid.events.length, 0)
  const midJson = JSON.stringify(mid.parser)
  assert.equal(midJson.includes('SECRET_MARKER_7501'), false)
  assert.equal(midJson.includes(privateValue), false)
  assert.equal(midJson.includes(titleValue), false)
  // Limits msg 2732/2733 and title 256/257.
  const msgOk = live(); msgOk.parser.feed(report('state=done:app=codex:msg=' + 'A'.repeat(2732)))
  assert.equal(msgOk.events.length, 1)
  const msgBad = live(); msgBad.parser.feed(report('state=done:app=codex:msg=' + 'A'.repeat(2733)))
  assert.equal(msgBad.events.length, 0)
  const titleOk = live(); titleOk.parser.feed(report('state=done:app=codex:title=' + 'A'.repeat(256)))
  assert.equal(titleOk.events.length, 1)
  const titleBad = live(); titleBad.parser.feed(report('state=done:app=codex:title=' + 'A'.repeat(257)))
  assert.equal(titleBad.events.length, 0)
  // Overflow does not apply any part and next valid frame still works.
  const afterOverflow = live()
  afterOverflow.parser.feed(report('state=blocked:app=codex:msg=' + 'A'.repeat(2733)) + report('state=idle:app=codex'))
  assert.deepEqual(afterOverflow.events, [{ type: 'report', state: 'idle', phase: 'ready', appId: 'codex', foreign: false }])
  // No decoding or accumulation primitives in shared implementation.
  const source = readFileSync(new URL('../../shared/agent-osc.js', import.meta.url), 'utf8')
  assert.equal(/\batob\b|Buffer\.from|TextDecoder|toString\(['"]base64|decodedText/.test(source), false)
})

test('id skips whole frame (including empty, clear, before/after state/message) and unknown keys keep enums', () => {
  const { parser, events } = live()
  for (const body of [
    'state=blocked:app=codex:id=child',
    'id=:state=done:app=codex',
    'state=clear:id=child',
    'state=clear:id=',
    'state=done:app=codex:msg=AAAA:id=child',
    `state=done:app=codex:title=${Buffer.from('x').toString('base64')}:id=child`,
    'state=done:app=codex:id=a/b'
  ]) parser.feed(report(body))
  assert.deepEqual(events, [])
  parser.feed(report('state=done:app=codex:progress=42:unknown=SECRET_MARKER'))
  assert.deepEqual(events, [{ type: 'report', state: 'done', phase: 'done', appId: 'codex', foreign: false }])
  assert.equal(JSON.stringify(events).includes('SECRET_MARKER'), false)
  assert.equal(JSON.stringify(parser).includes('SECRET_MARKER'), false)
})

test('strict syntax: duplicates/syntax errors/unknown state/app/key limits discard whole frame; 4096/4097 boundary recovers', () => {
  const { parser, events } = live()
  for (const body of [
    'state=done:state=idle:app=codex',
    'state=done:app=codex:app=claude',
    'state=blocked:kind=question:kind=auth:app=codex',
    'state=done:id=a:id=b',
    'state=done:msg=a:msg=b',
    'state=done:title=a:title=b',
    'state=nope:app=codex',
    'app=codex',
    'state=done:app=codex:',
    'state=done:app=codex:garbage',
    '=done:app=codex',
    'state=done:app=codex:msg=a b',
    'state=done:app=codex:msg=inv@lid',
    'state=done:app=codex:' + 'k'.repeat(17) + '=x',
    'state=done:app=' + 'a'.repeat(33),
    'state=done:app=bad/app',
    'state=done:app='
  ]) parser.feed(report(body))
  // 16-char unknown key and 32-char app are valid.
  parser.feed(report('state=done:app=' + 'a'.repeat(32) + ':' + 'k'.repeat(16) + '=x'))
  assert.equal(events.length, 1)
  // 4096 allowed, 4097 discarded, then recovery on the following valid frame.
  const prefix = 'state=done:app=codex:x='
  for (const end of [ST, BEL]) {
    const overhead = ('\x1b]7501;' + prefix + end).length
    const bodyAt = (total) => prefix + 'v'.repeat(total - overhead)
    const atLimit = live(); atLimit.parser.feed(frame(bodyAt(OSC7501_MAX_FRAME), end))
    assert.equal(atLimit.events.length, 1)
    const over = live(); over.parser.feed(frame(bodyAt(OSC7501_MAX_FRAME + 1), end) + report('state=idle:app=codex'))
    assert.deepEqual(over.events, [{ type: 'report', state: 'idle', phase: 'ready', appId: 'codex', foreign: false }])
  }
  // Long unterminated oversized sequence stays ignored until its terminator,
  // then a correct frame works; cancel also recovers.
  const long = live()
  long.parser.feed('\x1b]7501;state=done:msg=' + 'A'.repeat(100000))
  assert.equal(long.events.length, 0)
  assert.equal(JSON.stringify(long.parser).includes('A'.repeat(100)), false)
  long.parser.feed('\x07' + report('state=idle:app=codex'))
  assert.deepEqual(long.events, [
    { type: 'report', state: 'idle', phase: 'ready', appId: 'codex', foreign: false }
  ])
  long.parser.feed('\x1b]7501;state=done:msg=' + 'A'.repeat(100000) + '\x18' + report('state=working:app=codex'))
  assert.equal(long.events.at(-1).phase, 'working')
})

test('incomplete frame, reset, RIS, nested ESC and malformed strings do not emit or corrupt next frame', () => {
  const { parser, events } = live()
  parser.feed('\x1b]7501;state=done:app=codex\x1b')
  parser.reset()
  parser.feed('\\')
  parser.feed(frame('state=done:app=codex'))
  assert.equal(events.length, 1)
  parser.feed('\x1b]7501;state=done:app=codex\x1bX\x07')
  assert.equal(events.length, 1)
  parser.feed(frame('state=working:app=codex'))
  assert.equal(events.at(-1).phase, 'working')
  // RIS is recognized only outside strings: ESC c inside OSC discards that frame and is not a reset.
  const ris = live()
  ris.parser.feed('\x1b]7501;state=done\x1bc' + ':app=codex\x07')
  assert.deepEqual(ris.events, [])
  ris.parser.feed('\x1bc' + report('state=idle:app=codex'))
  assert.deepEqual(ris.events, [
    { type: 'ris' },
    { type: 'report', state: 'idle', phase: 'ready', appId: 'codex', foreign: false }
  ])
  // Encoded BEL inside DCS does not terminate it.
  const dcs = live()
  dcs.parser.feed('\x1bP\x07\x1b]7501;state=done:app=codex\x07\x1b\\' + report('state=idle:app=codex'))
  assert.equal(dcs.events.length, 1)
  assert.equal(dcs.events[0].phase, 'ready')
})

// Reference copy of the original title-only automaton, used only to compare
// behavior on the same synthetic streams. It is not production code.
class OriginalTitleAutomaton {
  constructor(onTitle, limit = 1024) { this.onTitle = onTitle; this.limit = limit; this.reset() }
  reset() { this.mode = 0; this.escaped = false; this.prefix = ''; this.body = '' }
  feed(data) {
    if (this.mode === 0 && !['\x1b', '\x90', '\x98', '\x9d', '\x9e', '\x9f'].some(c => data.includes(c))) return
    for (const c of data) {
      if (this.mode === 0) {
        if (c === '\x1b') this.mode = 1
        else if (c === '\x9d') this.mode = 2
        else if (/[\x90\x98\x9e\x9f]/.test(c)) this.mode = 5
        continue
      }
      if (this.mode === 1) {
        if (c === ']') this.mode = 2
        else if ('PX^_'.includes(c)) this.mode = 5
        else if (c !== '\x1b') this.reset()
        continue
      }
      if (c === '\x18' || c === '\x1a') { this.reset(); continue }
      const ends = c === '\x9c' || (this.escaped && c === '\\') || (this.mode !== 5 && c === '\x07')
      if (ends) {
        const title = this.mode === 3 && !this.escaped || this.mode === 3 && c === '\\' ? this.body : null
        this.reset()
        if (title !== null) this.onTitle(title)
        continue
      }
      if (this.escaped) { this.mode = this.mode === 5 ? 5 : 4; this.body = ''; this.prefix = '' }
      this.escaped = c === '\x1b'
      if (this.escaped) continue
      if (this.mode === 2) {
        if (!this.prefix && (c === '0' || c === '2')) this.prefix = c
        else if (this.prefix && c === ';') this.mode = 3
        else this.mode = 4
      } else if (this.mode === 3) {
        if (this.body.length + c.length > this.limit || /[\x00-\x1f\x7f-\x9f]/.test(c)) { this.body = ''; this.mode = 4 }
        else this.body += c
      }
    }
  }
}

test('synthetic streams: ordinary chunks, valid frame stream and multi-megabyte unterminated value stay bounded', () => {
  const { performance } = globalThis
  // Ordinary chunks: no events, no retained references.
  const ordinary = 'ordinary terminal output '.repeat(190)
  const p0 = new AgentOscParser({ onOsc: () => { throw new Error('ordinary output must not emit') } })
  const t0 = performance.now()
  for (let i = 0; i < 2000; i++) p0.feed(ordinary)
  const ordinaryMs = performance.now() - t0
  assert.equal(JSON.stringify(p0).includes('ordinary terminal output'), false)
  // Mixed titles/reports compared with the original automaton on identical data.
  const mixed = Array.from({ length: 200 }, (_, i) =>
    `plain ${i}\x1b]0;alpha${i}\x07\x1b]7501;state=blocked:kind=question:app=codex\x07\x1b]2;beta${i}\x1b\\`
  ).join('')
  const oldTitles = []; const oldP = new OriginalTitleAutomaton(t => oldTitles.push(t))
  const newTitles = []; const reports = []
  const newP = new AgentOscParser({ onOsc: f => { if (f.type === 'title') newTitles.push(f.body); else if (f.type === 'report') reports.push(f) }, resolveApp: a => a === 'codex' ? 'codex' : null })
  oldP.feed(mixed); newP.feed(mixed)
  assert.deepEqual(newTitles, oldTitles)
  assert.equal(newTitles.length, 400)
  assert.equal(reports.length, 200)
  assert.equal(reports.every(r => r.phase === 'question' && r.appId === 'codex' && r.foreign === false), true)
  // Multi-megabyte unterminated sensitive string: no accumulation, cancel recovers.
  const big = new AgentOscParser({ onOsc: () => {} })
  const giant = 'A'.repeat(64 * 1024)
  big.feed('\x1b]7501;state=blocked:app=codex:msg=')
  for (let i = 0; i < 48; i++) big.feed(giant) // 3 MiB
  assert.equal(JSON.stringify(big).includes('AAAA'), false)
  assert.ok(JSON.stringify(big).length < 4096)
  const recovered = live()
  recovered.parser.feed('\x1b]7501;state=blocked:app=codex:msg=' + 'A'.repeat(3 * 1024 * 1024) + '\x18' + report('state=done:app=codex'))
  assert.equal(recovered.events.length, 1)
  assert.equal(recovered.events[0].phase, 'done')
  // No CI threshold assertions; values are recorded for the report.
  assert.equal(Number.isFinite(ordinaryMs), true)
})
