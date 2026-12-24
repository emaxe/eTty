import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WindowState, normalizeWindowState, WINDOW_DEFAULTS, writeWindowState } from '../window-state.js'

const defaults = { version: 1, width: 900, height: 600, maximized: false }
const area = { width: 1920, height: 1080, scaleFactor: 1.5 }
const state = (width = 1120, height = 720, maximized = false) => ({ version: 1, width, height, maximized })
function fixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'etty-window-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'window-state.json')
  const warnings = []
  const store = new WindowState({ file, getWorkArea: () => area, log: { warn: (...args) => warnings.push(args) }, ...extra })
  return { dir, file, store, warnings }
}
function read(file) { return JSON.parse(readFileSync(file, 'utf8')) }

class FakeWindow extends EventEmitter {
  constructor({ width = 900, height = 600, show = true } = {}) {
    super()
    this.normal = { width, height, x: 0, y: 0 }
    this.maximized = false
    this.minimized = false
    this.fullscreen = false
    this.visible = show
    this.destroyed = false
    this.webContents = new EventEmitter()
    this.shows = []
  }
  getNormalBounds() { assert.ok(!this.destroyed); return { ...this.normal } }
  isMaximized() { assert.ok(!this.destroyed); return this.maximized }
  isMinimized() { return this.minimized }
  isFullScreen() { return this.fullscreen }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  show() { this.visible = true; this.shows.push(this.maximized); this.emit('show') }
  maximize() { this.maximized = true; this.emit('maximize'); if (!this.visible) this.show() }
  unmaximize() { this.maximized = false; this.emit('unmaximize') }
  resize(width, height) { this.normal = { width, height }; this.emit('resize') }
  minimize() { this.minimized = true; this.emit('minimize') }
  restore() { this.minimized = false; this.emit('restore') }
  close(veto = false) {
    this.emit('close', { defaultPrevented: veto })
    if (!veto) { this.destroyed = true; this.emit('closed') }
  }
}

test('missing or corrupt state is not written at read; whole invalid record resets', t => {
  const { store, file } = fixture(t)
  assert.deepEqual(store.load().state, defaults)
  assert.equal(existsSync(file), false)
  for (const raw of ['{', 'null', '[]', '{"version":2,"width":1120,"height":720,"maximized":false}']) {
    writeFileSync(file, raw)
    assert.deepEqual(store.load().state, defaults)
    assert.equal(readFileSync(file, 'utf8'), raw)
  }
})

test('validation rejects wrong type, unsafe/nonpositive/noninteger dimensions and nonboolean mode', () => {
  for (const invalid of ['1120', 0, -1, 3.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.deepEqual(normalizeWindowState(state(invalid), area).state, defaults)
    assert.deepEqual(normalizeWindowState(state(1120, invalid), area).state, defaults)
  }
  for (const invalid of ['false', 0, null, undefined]) {
    assert.deepEqual(normalizeWindowState({ ...state(), maximized: invalid }, area).state, defaults)
  }
})

test('DIP clamps independently; small workArea also caps minimum; idempotent and no coordinates', () => {
  const workArea = { width: 1280, height: 720, scaleFactor: 1.5 }
  const first = normalizeWindowState({ ...state(1600, 900, true), x: -3000, y: 300 }, workArea)
  assert.deepEqual(first.state, state(1280, 720, true))
  assert.deepEqual(first.options, { width: 1280, height: 720, minWidth: 400, minHeight: 300, show: false })
  assert.deepEqual(normalizeWindowState(first.state, workArea), first)
  assert.deepEqual(normalizeWindowState(state(1600, 320), workArea).state, state(1280, 320))
  assert.deepEqual(normalizeWindowState(state(Number.MAX_SAFE_INTEGER, 1), workArea).state, state(1280, 300))
  assert.deepEqual(normalizeWindowState(null, { width: 320, height: 240 }).options,
    { width: 320, height: 240, minWidth: 320, minHeight: 240 })
  assert.deepEqual(WINDOW_DEFAULTS, { width: 900, height: 600, minWidth: 400, minHeight: 300 })
})

test('atomic write round trips and failed replacement preserves previous file', t => {
  const { file, dir } = fixture(t)
  writeWindowState(file, state())
  assert.deepEqual(read(file), state())
  assert.throws(() => writeWindowState(file, state(1300), { rename: () => { throw new Error('denied') } }), /denied/)
  assert.deepEqual(read(file), state())
  assert.deepEqual(readdirSync(dir), ['window-state.json'])
})

test('ordinary window capture only commits on closed; cancellation, final veto and repeated close', t => {
  const { file, store } = fixture(t)
  writeWindowState(file, state())
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.resize(1230, 730)
  win.close(true)
  assert.deepEqual(read(file), state())
  win.resize(1310, 750)
  win.close(true)
  assert.deepEqual(read(file), state())
  win.resize(1400, 760)
  win.close()
  assert.deepEqual(read(file), state(1400, 760))
  assert.equal(win.listenerCount('resize'), 0)
  assert.equal(win.listenerCount('close'), 0)
})

test('maximized startup is hidden until maximize; write normal size not maximized work area', t => {
  const { file, store } = fixture(t)
  writeWindowState(file, state(1120, 720, true))
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  const reveal = store.attach(win, loaded.state)
  assert.equal(win.visible, false)
  win.emit('ready-to-show')
  reveal()
  assert.deepEqual(win.shows, [true])
  win.close()
  assert.deepEqual(read(file), state(1120, 720, true))
})

test('load failure reveals maximized window once', t => {
  const { store, file } = fixture(t)
  writeWindowState(file, state(1120, 720, true))
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.webContents.emit('did-fail-load', {}, -2, 'failure', '', false)
  assert.deepEqual(win.shows, [])
  win.webContents.emit('did-fail-load', {}, -2, 'failure', '', true)
  win.emit('ready-to-show')
  assert.deepEqual(win.shows, [true])
  win.close()
})

test('minimizing maximized window retains prior ordinary bounds and maximized state', t => {
  const { store, file } = fixture(t)
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.resize(1280, 710)
  win.maximize()
  win.minimize()
  // On minimize isMaximized/getNormalBounds may no longer describe the live geometry.
  win.maximized = false
  win.normal = { width: 0, height: 0 }
  win.emit('unmaximize')
  win.emit('resize')
  win.close()
  assert.deepEqual(read(file), state(1280, 710, true))
})

test('minimizing restored window preserves last normal bounds and false mode', t => {
  const { store, file } = fixture(t)
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.resize(1300, 710)
  win.maximize()
  win.unmaximize()
  win.minimize()
  win.normal = { width: 0, height: 0 }
  win.emit('resize')
  win.close()
  assert.deepEqual(read(file), state(1300, 710, false))
})

test('empty-tab window still saves once; storage errors never prevent close', t => {
  let writes = 0
  const { store, warnings } = fixture(t, { write: () => { writes++; throw new Error('disk full') } })
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.emit('close', {})
  win.emit('close', {})
  assert.equal(writes, 0)
  win.close()
  win.emit('closed')
  assert.equal(writes, 1)
  assert.equal(warnings.length, 1)
})

test('no explicit ordinary show while native maximize is pending', t => {
  const { store, file } = fixture(t)
  writeWindowState(file, state(1120, 720, true))
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  let requested = 0
  win.maximize = () => { requested++ }
  store.attach(win, loaded.state)
  win.emit('ready-to-show')
  assert.equal(requested, 1)
  assert.deepEqual(win.shows, [])
  win.maximized = true
  win.emit('maximize')
  win.show()
  assert.deepEqual(win.shows, [true])
  win.close()
  assert.deepEqual(read(file), state(1120, 720, true))
})

test('resize during minimize transition must not erase last explicit maximize', t => {
  const { store, file } = fixture(t)
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.resize(1240, 750)
  win.maximize()
  // During animation only resize arrives; there was no explicit unmaximize.
  win.maximized = false
  win.emit('resize')
  win.minimize()
  win.close()
  assert.deepEqual(read(file), state(1240, 750, true))
})

test('fractional DPI: settled window does not grow across repeated restarts', t => {
  class FractionalWindow extends FakeWindow {
    constructor(options) {
      super(options)
      // Constructor adds non-client frame to requested DIP size; setSize rounds
      // even-sized requests by +2 like Windows at 125%.
      this.normal = { x: 0, y: 0, width: options.width + 2, height: options.height + 2 }
    }
    setSize(width, height) {
      const even = n => (n % 2 ? n + 1 : n)
      this.normal = { x: 0, y: 0, width: even(width + 2), height: even(height + 2) }
      this.emit('resize')
    }
  }
  const { file, store } = fixture(t)
  writeWindowState(file, state(1120, 720))
  for (let i = 0; i < 5; i++) {
    const loaded = store.load()
    const win = new FractionalWindow(loaded.options)
    store.attach(win, loaded.state)
    assert.deepEqual(win.getNormalBounds(), { x: 0, y: 0, width: 1120, height: 720 })
    win.close()
    assert.deepEqual(read(file), state(1120, 720))
  }
  // An unreachable quantized size settles within 1 DIP and stays stable.
  writeWindowState(file, state(1121, 721))
  const first = store.load()
  const win = new FractionalWindow(first.options)
  store.attach(win, first.state)
  const settled = win.getNormalBounds()
  assert.ok(Math.abs(settled.width - 1121) <= 1 && Math.abs(settled.height - 721) <= 1)
  win.close()
  const saved = read(file)
  for (let i = 0; i < 4; i++) {
    const loaded = store.load()
    const next = new FractionalWindow(loaded.options)
    store.attach(next, loaded.state)
    next.close()
    assert.deepEqual(read(file), saved)
  }
})

test('late veto followed by forced destruction must not commit canceled close', t => {
  const { store, file } = fixture(t)
  writeWindowState(file, state())
  const loaded = store.load()
  const win = new FakeWindow(loaded.options)
  store.attach(win, loaded.state)
  win.resize(1300, 730)
  win.on('close', event => { event.defaultPrevented = true })
  win.emit('close', {})
  win.destroyed = true
  win.emit('closed')
  assert.deepEqual(read(file), state())
})
