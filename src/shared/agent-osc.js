// Shared OSC frame recognizer and bounded OSC 7501 profile parser.
// No Electron, DOM or terminal dependencies. Never retains ordinary output.

export const OSC7501_PROBE = '?'
export const OSC7501_REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\'
export const OSC7501_MAX_FRAME = 4096
export const OSC7501_MAX_MSG = 2732
export const OSC7501_MAX_TITLE = 256
export const OSC7501_MAX_KEY = 16
export const OSC7501_MAX_APP = 32

const STATES = new Map([
  ['idle', 'ready'],
  ['working', 'working'],
  ['done', 'done'],
  ['error', 'error'],
  ['clear', 'clear']
])
const BLOCKED_KINDS = new Map([
  ['permission', 'approval'],
  ['question', 'question'],
  ['auth', 'auth']
])
const KEY_RE = /^[a-z]{1,16}$/
const APP_RE = /^[A-Za-z0-9_.+-]{1,32}$/
const SIGNIFICANT = new Set(['app', 'state', 'kind', 'id', 'msg', 'title'])
const ALLOWED_VALUE_CHAR = /^[A-Za-z0-9_.,+/=-]$/

// Streaming parser for a single root OSC 7501 report body. It keeps only short
// keys/enum tokens and length counters; msg/title, id and unknown values are
// skipped character by character without storage or decoding.
class Osc7501Body {
  constructor({ resolveApp = () => null, probeOnly = false } = {}) {
    this.resolveApp = resolveApp
    this.probeOnly = probeOnly
    this.reset()
  }

  reset() {
    this.invalid = false
    this.bodyStarted = false
    this.hasId = false
    this.pairs = 0
    this.state = null
    this.kind = null
    this.app = null
    this.hasApp = false
    this.seen = new Set()
    this.part = 'key' // key | value
    this.key = ''
    this.keyTrailing = false
    this.trailingColon = false
    this.valKey = null
    this.storeValue = false
    this.valBuf = ''
    this.valLen = 0
    this.valStarted = false
    this.valTrailing = false
    this.probeLen = 0
    this.probeOk = true
  }

  fail() {
    this.invalid = true
    this.key = ''
    this.valBuf = ''
    this.valKey = null
    return false
  }

  char(c) {
    if (this.invalid) return true
    if (this.probeOnly) {
      this.bodyStarted = true
      this.probeLen++
      if (c !== OSC7501_PROBE || this.probeLen !== 1) this.probeOk = false
      return true
    }
    this.bodyStarted = true
    if (c.codePointAt(0) > 0x7f) return this.fail()
    if (this.part === 'key') {
      if (c === ' ') {
        if (this.key) this.keyTrailing = true
        return true
      }
      if (c === '=') {
        if (!KEY_RE.test(this.key)) return this.fail()
        return this.beginValue()
      }
      if (this.keyTrailing || c === ':') return this.fail()
      if (!/[a-z]/.test(c)) return this.fail()
      if (this.key.length >= OSC7501_MAX_KEY) return this.fail()
      this.key += c
      this.trailingColon = false
      return true
    }
    // part === 'value'
    if (c === ':') {
      if (!this.commitValue()) return false
      this.trailingColon = true
      return true
    }
    const sensitive = this.valKey === 'msg' || this.valKey === 'title' || this.valKey === 'id'
    if (this.storeValue) {
      if (c === ' ') {
        if (this.valStarted) this.valTrailing = true
        return true
      }
      if (this.valTrailing) return this.fail()
      if (!ALLOWED_VALUE_CHAR.test(c)) return this.fail()
      this.valStarted = true
      if (this.valBuf.length >= 64) return this.fail()
      this.valBuf += c
      return true
    }
    // Skipped value: sensitive (msg/title/id) or unknown key. Only counters.
    if (c === ' ') {
      if (this.valStarted) this.valTrailing = true
      return true
    }
    if (this.valTrailing) return this.fail()
    if (!ALLOWED_VALUE_CHAR.test(c)) return this.fail()
    this.valStarted = true
    this.valLen++
    if (this.valKey === 'msg' && this.valLen > OSC7501_MAX_MSG) return this.fail()
    if (this.valKey === 'title' && this.valLen > OSC7501_MAX_TITLE) return this.fail()
    if (sensitive) return true
    return true
  }

  beginValue() {
    if (SIGNIFICANT.has(this.key)) {
      if (this.seen.has(this.key)) return this.fail()
      this.seen.add(this.key)
    }
    this.part = 'value'
    this.keyTrailing = false
    this.valKey = this.key
    this.storeValue = this.key === 'app' || this.key === 'state' || this.key === 'kind'
    this.valBuf = ''
    this.valLen = 0
    this.valStarted = false
    this.valTrailing = false
    return true
  }

  commitValue() {
    if (this.keyTrailing) return this.fail()
    if (this.storeValue) {
      if (this.valKey === 'app') {
        if (!APP_RE.test(this.valBuf)) return this.fail()
        this.app = this.valBuf
        this.hasApp = true
      } else if (this.valKey === 'state') {
        if (!(this.valBuf === 'blocked' || STATES.has(this.valBuf))) return this.fail()
        this.state = this.valBuf
      } else if (this.valKey === 'kind') {
        if (this.valBuf.length > 32) return this.fail()
        this.kind = this.valBuf
      }
    } else if (this.valKey === 'id') {
      this.hasId = true
    }
    this.pairs++
    this.resetPair()
    return true
  }

  resetPair() {
    this.part = 'key'
    this.key = ''
    this.keyTrailing = false
    this.valKey = null
    this.storeValue = false
    this.valBuf = ''
    this.valLen = 0
    this.valStarted = false
    this.valTrailing = false
  }

  finish() {
    if (this.invalid) return null
    if (this.probeOnly) return this.probeOk && this.probeLen === 1 ? { type: 'probe' } : null
    if (!this.bodyStarted) return null
    if (this.part === 'value') {
      if (!this.commitValue()) return null
    }
    if (this.part !== 'key' || this.key !== '') return null
    if (this.trailingColon) return null
    if (this.hasId) return null
    if (!this.state) return null
    if (this.state === 'clear') {
      return { type: 'report', state: 'clear', phase: 'clear', appId: null, foreign: false }
    }
    const phase = this.state === 'blocked'
      ? (BLOCKED_KINDS.get(this.kind) || 'attention')
      : STATES.get(this.state)
    if (!phase) return null
    const appId = this.hasApp ? this.resolveApp(this.app) : null
    const safeAppId = typeof appId === 'string' && /^[A-Za-z0-9_.+-]{1,64}$/.test(appId) ? appId : null
    return {
      type: 'report',
      state: this.state,
      phase,
      appId: safeAppId,
      foreign: !safeAppId
    }
  }
}

export class AgentOscParser {
  constructor({ onOsc = () => {}, titleLimit = 1024, probeOnly = false, resolveApp = null } = {}) {
    this.onOsc = onOsc
    this.titleLimit = titleLimit
    this.probeOnly = probeOnly
    this.resolveApp = resolveApp
    this.reset()
  }

  reset() {
    this.mode = 0 // 0 ground, 1 escape, 2 osc id, 3 collect title/boundary, 4 ignore OSC, 5 ignore string, 6 OSC 7501
    this.escaped = false
    this.prefix = ''
    this.collectKind = null
    this.body = ''
    this.seqLen = 0
    this.osc7501 = null
    this.boundaryBody = ''
    this.introEsc = false
  }

  get titleBody() {
    return this.collectKind === 'title' ? this.body : ''
  }

  _cancelString() {
    this.mode = 0
    this.escaped = false
    this.prefix = ''
    this.collectKind = null
    this.body = ''
    this.seqLen = 0
    this.osc7501 = null
    this.boundaryBody = ''
  }

  _ignoreOsc() {
    this.mode = 4
    this.escaped = false
    this.collectKind = null
    this.body = ''
    this.boundaryBody = ''
    this.osc7501 = null
    this.seqLen = 0
  }

  _finishOsc() {
    const mode = this.mode
    const body = this.body
    const collectKind = this.collectKind
    const osc = this.osc7501
    const boundaryBody = this.boundaryBody
    this.mode = 0
    this.escaped = false
    this.prefix = ''
    this.collectKind = null
    this.body = ''
    this.boundaryBody = ''
    this.osc7501 = null
    this.seqLen = 0
    if (mode === 3) {
      if (collectKind === 'title') this.onOsc({ type: 'title', body })
      else if (collectKind === 'boundary' && (boundaryBody[0] === 'A' || boundaryBody[0] === 'C')) {
        this.onOsc({ type: 'boundary', busy: boundaryBody[0] === 'C' })
      }
    } else if (mode === 6 && osc) {
      const result = osc.finish()
      if (result) this.onOsc(result)
    }
  }

  _bumpSeq(len = 1) {
    this.seqLen += len
    if (this.mode === 6 && this.seqLen > OSC7501_MAX_FRAME) {
      this._ignoreOsc()
      return false
    }
    return true
  }

  feed(data) {
    if (!data) return
    // Ordinary streams are the hot path. Skip whole chunks without control introducers.
    if (this.mode === 0) {
      let found = false
      for (const c of ['\x1b', '\x90', '\x98', '\x9d', '\x9e', '\x9f']) {
        if (data.includes(c)) { found = true; break }
      }
      if (!found) return
    }
    for (const c of data) {
      if (this.mode === 0) {
        if (c === '\x1b') { this.mode = 1; this.escaped = false }
        else if (c === '\x9d') { this.mode = 2; this.prefix = ''; this.seqLen = 1; this.escaped = false; this.introEsc = false }
        else if (c === '\x90' || c === '\x98' || c === '\x9e' || c === '\x9f') { this.mode = 5; this.escaped = false }
        continue
      }
      if (this.mode === 1) {
        if (c === ']') { this.mode = 2; this.prefix = ''; this.seqLen = 2; this.escaped = false; this.introEsc = true }
        else if (c === 'P' || c === 'X' || c === '^' || c === '_') { this.mode = 5; this.escaped = false }
        else if (c === 'c') { this.onOsc({ type: 'ris' }); this._cancelString() }
        else if (c === '\x1b') { /* restart escape */ }
        else { this.mode = 0 }
        continue
      }
      if (c === '\x18' || c === '\x1a') { this._cancelString(); continue }
      if (this.escaped && c === '\\') {
        if (this.mode === 6) this._bumpSeq(2)
        if (this.mode >= 2 && this.mode !== 5) this._finishOsc()
        else { this.mode = 0; this.escaped = false }
        continue
      }
      if (c === '\x9c') {
        if (this.mode === 6) { this._cancelString(); continue }
        if (this.escaped && this.mode !== 5) { this._cancelString(); continue }
        if (this.mode >= 2) this._finishOsc()
        continue
      }
      if (c === '\x07' && this.mode !== 5) {
        if (this.escaped) { this._cancelString(); continue }
        if (this.mode === 6) this._bumpSeq(1)
        this._finishOsc()
        continue
      }
      if (this.escaped) {
        // Malformed nested ESC inside a control string. OSC is abandoned;
        // DCS/APC/PM/SOS stay ignored until their terminator.
        if (this.mode === 5) this.escaped = c === '\x1b'
        else {
          this._ignoreOsc()
          this.escaped = c === '\x1b'
        }
        continue
      }
      if (c === '\x1b') {
        this.escaped = true
        continue
      }
      if (this.mode === 2) {
        this.seqLen++
        if (/[0-9]/.test(c)) {
          if (this.prefix.length < 8) this.prefix += c
          else this._ignoreOsc()
        } else if (c === ';') {
          const id = this.prefix
          this.prefix = ''
          if ((id === '0' || id === '2') && !this.probeOnly) {
            this.mode = 3
            this.collectKind = 'title'
            this.body = ''
            this.seqLen = 0
          } else if (id === '133' && !this.probeOnly) {
            this.mode = 3
            this.collectKind = 'boundary'
            this.boundaryBody = ''
            this.seqLen = 0
          } else if (id === '7501' && this.introEsc) {
            this.mode = 6
            this.osc7501 = new Osc7501Body({ resolveApp: this.resolveApp || (() => null), probeOnly: this.probeOnly })
            if (this.seqLen > OSC7501_MAX_FRAME) this._ignoreOsc()
          } else this._ignoreOsc()
        } else this._ignoreOsc()
        continue
      }
      if (this.mode === 4) continue
      if (this.mode === 5) continue
      if (this.mode === 3) {
        if (this.collectKind === 'title') {
          if (this.body.length + c.length > this.titleLimit || /[\x00-\x1f\x7f-\x9f]/.test(c)) this._ignoreOsc()
          else this.body += c
        } else {
          if (this.boundaryBody.length >= 16 || /[\x00-\x1f\x7f-\x9f]/.test(c)) this._ignoreOsc()
          else this.boundaryBody += c
        }
        continue
      }
      if (this.mode === 6) {
        if (!this._bumpSeq(1)) continue
        const osc = this.osc7501
        if (!osc) { this._ignoreOsc(); continue }
        if (!osc.char(c)) this._ignoreOsc()
      }
    }
  }
}
