import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

// Platform is computed on import; use synthetic Windows in this process.
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
const writes = []
let failCopy = false
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    clipboard: {
      writeText(text) {
        writes.push(text)
        return failCopy ? Promise.reject(new Error('synthetic failure')) : Promise.resolve()
      }
    }
  }
})
after(() => {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
  else delete globalThis.navigator
})
const { TerminalKeyboardHandler } = await import('../../renderer/features/terminal/terminal-keyboard-handler.js')
const selection = 'Привет, ёж 123\n  "тест" ABC'
const key = (patch = {}) => ({
  type: 'keydown', code: 'KeyC', key: 'с', ctrlKey: true, shiftKey: false,
  altKey: false, metaKey: false, repeat: false,
  getModifierState: name => false,
  preventDefault() { this.defaultPrevented = true },
  ...patch
})

function fixture(selected = true, onCtrlV = null) {
  writes.length = 0
  const pty = []
  let dispatch
  const term = {
    hasSelection: () => selected,
    getSelection: () => selection,
    attachCustomKeyEventHandler(fn) { dispatch = fn }
  }
  const handler = new TerminalKeyboardHandler({ write: (...args) => pty.push(args) }, () => 'kitty', onCtrlV)
  handler.attach(term, 42)
  return { term, pty, handler, send: event => dispatch(event) }
}

test('R10.2 Ctrl+C RU physical KeyC with selection copies once, never becomes SIGINT', async () => {
  const f = fixture()
  const event = key()
  assert.equal(f.send(event), false)
  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(writes, [selection])
  assert.equal(f.send(key({ type: 'keypress' })), false)
  assert.equal(f.send(key({ type: 'keyup' })), false)
  assert.deepEqual(writes, [selection])
  assert.deepEqual(f.pty, [])
  f.handler.detach()
})

test('copy EN/RU, Shift, upper case and no-code legacy events', () => {
  for (const patch of [
    { key: 'c' }, { key: 'C', shiftKey: true }, { key: 'С', shiftKey: true },
    { key: 'c', code: undefined }, { key: 'C', code: '', shiftKey: true }
  ]) {
    const f = fixture()
    assert.equal(f.send(key(patch)), false)
    assert.deepEqual(writes, [selection])
    assert.deepEqual(f.pty, [])
  }
})

test('Ctrl+C with no selection passes through; AltGr/Meta never copy', () => {
  const f = fixture(false)
  assert.equal(f.send(key()), true)
  assert.deepEqual(writes, [])
  const selected = fixture()
  for (const patch of [
    { altKey: true }, { metaKey: true }, { key: 'c', getModifierState: name => name === 'AltGraph' }
  ]) assert.equal(selected.send(key(patch)), true)
  assert.deepEqual(writes, [])
  assert.deepEqual(selected.pty, [])
})

test('clipboard rejection remains handled and does not send a control byte', async () => {
  const f = fixture()
  failCopy = true
  try {
    assert.equal(f.send(key({ key: 'c' })), false)
    await Promise.resolve()
    assert.deepEqual(f.pty, [])
    assert.deepEqual(writes, [selection])
  } finally { failCopy = false }
})

const { TerminalTextPaste } = await import('../../renderer/features/terminal/terminal-text-paste.js')
function pasteFixture(readText = async () => selection) {
  const pasted = []
  const notices = []
  const listeners = new Map()
  const element = {
    addEventListener(type, callback, capture = false) {
      const key = type + ':' + capture
      const list = listeners.get(key) || new Set()
      list.add(callback)
      listeners.set(key, list)
    },
    removeEventListener(type, callback, capture = false) {
      listeners.get(type + ':' + capture)?.delete(callback)
    },
    dispatchEvent(event) {
      for (const capture of [true, false]) {
        for (const callback of listeners.get(event.type + ':' + capture) || []) {
          callback(event)
          if (event.immediateStopped) return !event.defaultPrevented
        }
      }
      return !event.defaultPrevented
    }
  }
  const view = new EventTarget()
  const inside = {}
  const doc = { hasFocus: () => true, activeElement: inside, defaultView: view }
  element.ownerDocument = doc
  element.contains = target => target === inside
  const term = { element, modes: { mouseTrackingMode: 'none' },
    focus() { doc.activeElement = inside }, paste(text) { pasted.push(text) } }
  const tab = { term, pid: 42 }
  let active = tab
  const textPaste = new TerminalTextPaste({
    getActiveTab: () => active, readText,
    notify: (...args) => notices.push(args)
  })
  textPaste.attach(tab)
  let send
  term.attachCustomKeyEventHandler = handler => { send = handler }
  term.hasSelection = () => false
  const pty = []
  const keyboard = new TerminalKeyboardHandler({ write: (...args) => pty.push(args) }, null, () => false, () => void textPaste.paste())
  keyboard.attach(term, tab.pid)
  return { tab, term, element, view, doc, pasted, notices, pty, textPaste, listeners,
    setActive(value) { active = value }, send: event => send(event) }
}
const pasteKey = (patch = {}) => key({ key: 'м', code: 'KeyV', ...patch })

test('Windows Ctrl+V and Ctrl+Shift+V EN/RU call term.paste once, suppress xterm and default', async () => {
  for (const patch of [{}, { key: 'v' }, { key: 'М', shiftKey: true }, { key: 'V', shiftKey: true }, { code: undefined, key: 'v' }]) {
    let reads = 0
    const f = pasteFixture(async () => { reads++; return selection })
    const event = pasteKey(patch)
    assert.equal(f.send(event), false)
    assert.equal(event.defaultPrevented, true)
    assert.equal(f.send(pasteKey({ ...patch, type: 'keypress' })), false)
    assert.equal(f.send(pasteKey({ ...patch, type: 'keyup' })), false)
    assert.equal(f.send(pasteKey({ ...patch, repeat: true })), false)
    await Promise.resolve()
    assert.equal(reads, 1)
    assert.deepEqual(f.pasted, [selection])
    assert.deepEqual(f.pty, [])
    f.textPaste.detach()
  }
})

test('AltGr/Meta do not paste; ordinary Cyrillic м remains ordinary input', async () => {
  let reads = 0
  const f = pasteFixture(async () => { reads++; return selection })
  for (const patch of [{ altKey: true }, { metaKey: true }, { getModifierState: n => n === 'AltGraph' }]) {
    assert.equal(f.send(pasteKey(patch)), true)
  }
  assert.equal(f.send(pasteKey({ ctrlKey: false })), false)
  assert.deepEqual(f.pty, [[42, 'м']])
  await Promise.resolve()
  assert.equal(reads, 0)
  f.textPaste.detach()
})

test('empty clipboard and rejected read do not write to PTY; error contains no clipboard text', async () => {
  const empty = pasteFixture(async () => '')
  await empty.textPaste.paste()
  assert.deepEqual(empty.pasted, [])
  assert.deepEqual(empty.notices, [])
  const error = pasteFixture(async () => { throw new Error('PRIVATE_TEXT') })
  await error.textPaste.paste()
  assert.deepEqual(error.pasted, [])
  assert.equal(error.notices.length, 1)
  assert.doesNotMatch(JSON.stringify(error.notices), /PRIVATE_TEXT/)
  assert.deepEqual(error.pty, [])
  empty.textPaste.detach()
  error.textPaste.detach()
})

test('pending clipboard read cannot cross tab, focus, window blur, PID or attach lifetime', async () => {
  for (const change of [
    f => { f.setActive({}); f.textPaste.invalidate(); f.setActive(f.tab) },
    f => { f.setActive({}) },
    f => { f.doc.activeElement = null },
    f => { f.element.dispatchEvent(new Event('focusout')) },
    f => { f.view.dispatchEvent(new Event('blur')) },
    f => { f.tab.pid++ },
    f => { f.tab.term = {} },
    f => { f.textPaste.detach(); f.textPaste.attach(f.tab) },
    f => { f.textPaste.detach() }
  ]) {
    let resolve
    const f = pasteFixture(() => new Promise(r => { resolve = r }))
    const pending = f.textPaste.paste()
    change(f)
    resolve(selection)
    await pending
    assert.deepEqual(f.pasted, [])
    assert.deepEqual(f.pty, [])
    f.textPaste.detach()
  }
})

const contextMenu = (patch = {}) => ({
  type: 'contextmenu', button: 2, pointerType: 'mouse',
  ctrlKey: false, shiftKey: false, altKey: false, metaKey: false,
  preventDefault() { this.defaultPrevented = true },
  stopImmediatePropagation() { this.immediateStopped = true },
  ...patch
})

test('right-click paste handles exactly one mouse gesture after repeated attach/detach with new PID', async () => {
  let reads = 0
  const f = pasteFixture(async () => { reads++; return selection })
  for (let i = 0; i < 2; i++) {
    f.textPaste.detach()
    assert.equal(f.listeners.get('contextmenu:true')?.size, 0)
    f.tab.pid++
    f.textPaste.attach(f.tab)
  }
  assert.equal(f.listeners.get('contextmenu:true')?.size, 1)
  let nativeContextMenu = 0
  f.element.addEventListener('contextmenu', () => nativeContextMenu++)
  const event = contextMenu()
  f.element.dispatchEvent(event)
  await Promise.resolve()
  assert.equal(event.defaultPrevented, true)
  assert.equal(event.immediateStopped, true)
  assert.deepEqual(f.pasted, [selection])
  assert.equal(reads, 1)
  assert.equal(nativeContextMenu, 0)
  f.textPaste.detach()
  const after = contextMenu()
  f.element.dispatchEvent(after)
  await Promise.resolve()
  assert.equal(after.defaultPrevented, undefined)
  assert.equal(nativeContextMenu, 1)
  assert.equal(reads, 1)
})

test('right-click never intercepts selection, mouse-tracking TUI, keyboard/touch menu or inactive tab', async () => {
  for (const [change, patch] of [
    [f => { f.term.hasSelection = () => true }, {}],
    [f => { f.term.modes.mouseTrackingMode = 'any' }, {}],
    [f => { f.setActive({}) }, {}],
    [f => { f.doc.hasFocus = () => false }, {}],
    [() => {}, { button: 0 }],
    [() => {}, { pointerType: 'touch' }],
    [() => {}, { shiftKey: true }],
    [() => {}, { ctrlKey: true }],
    [() => {}, { altKey: true }],
    [() => {}, { metaKey: true }],
    [() => {}, { defaultPrevented: true }]
  ]) {
    let reads = 0
    const f = pasteFixture(async () => { reads++; return selection })
    change(f)
    const event = contextMenu(patch)
    f.element.dispatchEvent(event)
    await Promise.resolve()
    assert.equal(event.immediateStopped, undefined)
    assert.equal(reads, 0)
    assert.deepEqual(f.pasted, [])
    f.textPaste.destroy()
  }
})

test('right-click uses the same delayed-read guard after focus loss and reconnect', async () => {
  let resolve
  const f = pasteFixture(() => new Promise(r => { resolve = r }))
  f.element.dispatchEvent(contextMenu())
  f.view.dispatchEvent(new Event('blur'))
  f.tab.pid++
  f.textPaste.attach(f.tab)
  resolve(selection)
  await Promise.resolve()
  assert.deepEqual(f.pasted, [])
  f.textPaste.destroy()
})

test('Mac and Linux preserve existing keyboard and Mac image paste path in separate platform processes', () => {
  const keyboardUrl = new URL('../../renderer/features/terminal/terminal-keyboard-handler.js', import.meta.url).href
  const imageUrl = new URL('../../renderer/features/terminal/terminal-image-paste.js', import.meta.url).href
  for (const [ua, mac] of [['Macintosh Mac OS X', true], ['X11 Linux x86_64', false]]) {
    const source = `
      import assert from 'node:assert/strict'
      const written = []
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
        userAgent: ${JSON.stringify(ua)},
        clipboard: { writeText: text => { written.push(text); return Promise.resolve() } }
      } })
      const { TerminalKeyboardHandler } = await import(${JSON.stringify(keyboardUrl)})
      const { TerminalImagePaste } = await import(${JSON.stringify(imageUrl)})
      const mac = ${mac}
      let handler
      let selected = true
      let textReads = 0
      const pty = []
      const term = { hasSelection: () => selected, getSelection: () => 'Тест',
        attachCustomKeyEventHandler: fn => { handler = fn } }
      const image = new TerminalImagePaste({ api: {
        clipboardUploadImage: async () => ({ success: true, path: '/synthetic/image.png' }),
        ptyWrite: (...args) => pty.push(args)
      }, getTab: () => ({ pid: 7, ssh: {}, _sshFsAvailable: true, term: { modes: { bracketedPasteMode: true } } }) })
      const keyboard = new TerminalKeyboardHandler({ write: (...args) => pty.push(args) }, null,
        () => image.handleCtrlV(), () => textReads++)
      keyboard.attach(term, 7)
      const press = (patch = {}) => handler({ type: 'keydown', key: 'c', code: 'KeyC',
        ctrlKey: !mac, metaKey: mac, altKey: false, shiftKey: false, preventDefault() {}, ...patch })
      assert.equal(press(), false)
      assert.deepEqual(written, ['Тест'])
      assert.equal(press({ ctrlKey: true, metaKey: false, shiftKey: true }), false)
      assert.deepEqual(written, ['Тест','Тест'])
      selected = false
      assert.equal(press({ ctrlKey: true, metaKey: false }), true)
      assert.equal(press({ key: 'v', code: 'KeyV', ctrlKey: true, metaKey: false }), !mac)
      await Promise.resolve()
      assert.equal(textReads, 0)
      assert.deepEqual(pty, mac ? [[7, '\\x1b[200~/synthetic/image.png\\x1b[201~']] : [])
      keyboard.detach()
      image.detach()
    `
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
  }
})
