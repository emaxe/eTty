import { test } from 'node:test'
import assert from 'node:assert/strict'
import { moveWindow } from '../window-move.js'

class QuantizedWindow {
  constructor({ x = 317, y = 107, width = 903, height = 602 } = {}) {
    this.x = x
    this.y = y
    this.width = width
    this.height = height
    this.maximized = false
    this.fullscreen = false
    this.destroyed = false
    this.positionCalls = 0
    this.boundsCalls = 0
  }
  isDestroyed() { return this.destroyed }
  isMaximized() { return this.maximized }
  isFullScreen() { return this.fullscreen }
  getBounds() { return { x: this.x, y: this.y, width: this.width, height: this.height } }
  setPosition(x, y) {
    this.positionCalls++
    // Electron 45 on Windows at 125% DPI inflates bounds on each setPosition.
    this.x = x
    this.y = y
    this.width += 2
    this.height += 1
  }
  setBounds({ x, y, width, height }) {
    this.boundsCalls++
    this.x = x
    this.y = y
    // Fractional-DPI quantization: actual bounds differ from the request by 1 DIP.
    this.width = width + 1
    this.height = height + 1
  }
}

test('Windows fractional DPI drag preserves window size across repeated moves', () => {
  const win = new QuantizedWindow()
  const startWidth = 903
  const startHeight = 602
  for (let i = 0; i < 30; i++) {
    const dx = i % 2 === 0 ? 12 : 0
    const dy = i % 2 === 0 ? 8 : 0
    moveWindow(win, { x: 300 - dx, y: 100 - dy, width: startWidth, height: startHeight }, 'win32')
    const bounds = win.getBounds()
    assert.equal(bounds.width, startWidth)
    assert.equal(bounds.height, startHeight)
    assert.equal(bounds.x, 300 - dx)
    assert.equal(bounds.y, 100 - dy)
  }
  assert.equal(win.positionCalls, 0, 'must not use setPosition on Windows')
  assert.ok(win.boundsCalls >= 30)
})

test('drag preserves size without renderer-supplied size using current bounds', () => {
  const win = new QuantizedWindow()
  const start = win.getBounds()
  moveWindow(win, { x: 100, y: 80 }, 'win32')
  assert.deepEqual({ width: win.getBounds().width, height: win.getBounds().height },
    { width: start.width, height: start.height })
})

test('non-Windows, maximized and fullscreen windows keep setPosition behavior', () => {
  for (const [platform, prepare] of [
    ['darwin', () => {}],
    ['linux', () => {}],
    ['win32', win => { win.maximized = true }],
    ['win32', win => { win.fullscreen = true }]
  ]) {
    const win = new QuantizedWindow()
    prepare(win)
    moveWindow(win, { x: 100, y: 80, width: 903, height: 602 }, platform)
    assert.equal(win.positionCalls, 1)
    assert.equal(win.boundsCalls, 0)
  }
})

test('destroyed window is ignored', () => {
  const win = new QuantizedWindow()
  win.destroyed = true
  moveWindow(win, { x: 0, y: 0, width: 903, height: 602 }, 'win32')
  assert.equal(win.positionCalls, 0)
  assert.equal(win.boundsCalls, 0)
})
