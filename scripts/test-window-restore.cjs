const { app, dialog, ipcMain, screen } = require('electron')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { mkdirSync, writeFileSync } = require('node:fs')
const { setTimeout: pause } = require('node:timers/promises')

const env = process.env
const root = env.ETTY_WINDOW_TEST_ROOT
const profile = env.ETTY_WINDOW_TEST_PROFILE
const phase = env.ETTY_WINDOW_TEST_PHASE
const mode = env.ETTY_WINDOW_TEST_MODE
assert.ok(root && profile && ['save', 'restore'].includes(phase) && ['normal', 'maximized'].includes(mode))
mkdirSync(env.APPDATA, { recursive: true })
mkdirSync(env.LOCALAPPDATA, { recursive: true })
for (const [key, value] of Object.entries({
  appData: env.APPDATA, userData: profile, sessionData: env.ETTY_WINDOW_TEST_SESSION,
  logs: env.ETTY_WINDOW_TEST_LOGS, home: env.HOME, temp: env.TMPDIR
})) app.setPath(key, value)
app.setAppPath(root)

// Observe the real IPC requests and responses, without substituting PTY creation or resize.
const sizes = new Map()
const originalHandle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, handler) => originalHandle(channel, channel === 'pty:create'
  ? async (event, options) => {
      assert.ok(!options.ssh, 'Test must never connect to SSH')
      const result = await handler(event, options)
      assert.ok(result.pid)
      sizes.set(result.pid, [options.cols, options.rows])
      return result
    }
  : handler)
ipcMain.on('pty:resize', (_, { pid, cols, rows }) => sizes.set(pid, [cols, rows]))
let restorePrompts = 0
dialog.showMessageBox = async (_, options) => {
  assert.equal(phase, 'restore')
  assert.equal(options.title, 'Восстановление вкладок')
  assert.equal(options.message, 'Восстановить 2 вкладок?')
  restorePrompts++
  return { response: 0, checkboxChecked: false }
}
dialog.showErrorBox = (title, message) => fail(new Error(title + ': ' + message))
dialog.showMessageBoxSync = (_, options) => { throw new Error('Unexpected synchronous dialog: ' + options.title) }

let win
let failed = false
const geometry = w => ({
  bounds: w.getBounds(), normal: w.getNormalBounds(), maximized: w.isMaximized(),
  minimized: w.isMinimized(), visible: w.isVisible()
})
function fail(error) {
  if (failed) return
  failed = true
  console.error('[R11]', error, win && !win.isDestroyed() ? geometry(win) : null)
  app.exit(1)
}
const guard = setTimeout(() => fail(new Error('Scenario deadline exceeded')), 80_000)
process.on('unhandledRejection', fail)
process.on('uncaughtException', fail)

async function stable(read, accept, description) {
  const deadline = Date.now() + 15_000
  let previous, since, last
  while (Date.now() < deadline) {
    last = await read()
    const signature = JSON.stringify(last)
    if (accept(last)) {
      if (signature !== previous) since = Date.now()
      else if (Date.now() - since >= 300) return last
      previous = signature
    } else previous = undefined
    await pause(50)
  }
  throw new Error('Timed out: ' + description + '; last=' + JSON.stringify(last))
}

app.once('browser-window-created', (_, window) => {
  win = window
  const display = screen.getPrimaryDisplay()
  let first
  const captureFirst = () => { if (!first) first = geometry(win) }
  win.once('show', captureFirst)
  // Some platforms create a visible native window synchronously.
  if (win.isVisible()) captureFirst()
  win.webContents.once('did-fail-load', (_, code, description) => fail(new Error(code + ': ' + description)))
  win.webContents.once('did-finish-load', async () => {
    try {
      const evaluate = code => win.webContents.executeJavaScript(code)
      const ready = count => stable(() => evaluate('(() => { const b = window.__tabBar; return b?.tabs.length === ' + count + ' && b.tabs.every(t => t.pid && !t._processExited) && !!b.getActive()?.term.element })()'), Boolean, count + ' local tabs')
      const measureGrid = async () => {
        const grid = await evaluate('(() => { const t = window.__tabBar.getActive(); const p = t.fitAddon.proposeDimensions(); const r = t.container.getBoundingClientRect(); return {pid:t.pid, actual:[t.term.cols,t.term.rows], proposed:p ? [p.cols,p.rows] : null, container:[r.width,r.height]} })()')
        return { ...grid, pty: sizes.get(grid.pid) || null }
      }
      const grid = () => stable(measureGrid, g => g.pid && g.proposed && g.container.every(n => n > 0) && g.pty, 'active grid')
      await ready(phase === 'save' ? 1 : 2)
      const initial = await stable(() => geometry(win), g => g.visible && !g.minimized, 'initial geometry')
      const grids = []
      let unmaximized
      if (phase === 'save') {
        await evaluate('document.getElementById("tab-add").click()')
        await ready(2)
        const area = display.workArea
        const width = Math.min(area.width - 24, initial.bounds.width + 160)
        const height = Math.min(area.height - 24, initial.bounds.height + 90)
        assert.ok(width >= 400 && height >= 300, 'Insufficient desktop work area')
        win.setSize(width, height)
        // At fractional DPI Windows/Electron rounds a requested DIP size by up to
        // 1 DIP per side plus frame quantization (observed up to 2 DIP at 125%).
        const sizeRounding = display.scaleFactor % 1 ? 2 : 1
        await stable(() => geometry(win), g => !g.maximized && Math.abs(g.bounds.width - width) <= sizeRounding && Math.abs(g.bounds.height - height) <= sizeRounding, 'changed normal size')
        if (mode === 'maximized') {
          win.maximize()
          await stable(() => geometry(win), g => g.maximized, 'maximized')
        }
      }
      const final = await stable(() => geometry(win), g => g.visible && !g.minimized, 'final geometry')
      grids.push(await grid())
      if (phase === 'restore') {
        await evaluate('window.__tabBar.tabs.find(t => t !== window.__tabBar.getActive()).element.click()')
        const other = await stable(measureGrid, g => g.pid !== grids[0].pid && g.proposed && g.container.every(n => n > 0) && g.pty, 'restored inactive grid')
        grids.push(other)
        if (mode === 'maximized') {
          // Retain mismatched measurements on the baseline; don't manufacture restored state.
          if (win.isMaximized()) {
            await stable(() => evaluate('getComputedStyle(document.getElementById("btn-restore")).display !== "none" && getComputedStyle(document.getElementById("btn-maximize")).display === "none"'), Boolean, 'Restore titlebar button')
            await evaluate('document.getElementById("btn-restore").click()')
          }
          unmaximized = await stable(() => geometry(win), g => !g.maximized, 'unmaximized')
          await stable(() => evaluate('getComputedStyle(document.getElementById("btn-maximize")).display !== "none" && getComputedStyle(document.getElementById("btn-restore")).display === "none"'), Boolean, 'Maximize titlebar button')
        }
      }
      assert.ok(first, 'No visible window observed')
      const tabIds = await evaluate('window.__tabBar.tabs.map(t => t.tabId)')
      writeFileSync(env.ETTY_WINDOW_TEST_RESULT, JSON.stringify({
        pid: process.pid, platform: process.platform, electron: process.versions.electron,
        display: { workArea: display.workArea, scaleFactor: display.scaleFactor },
        phase, mode, initial, first, final, unmaximized, grids, tabIds, restorePrompts
      }))
      win.once('closed', () => clearTimeout(guard))
      if (mode === 'maximized') app.quit()
      else win.close()
    } catch (error) { fail(error) }
  })
})
require(join(root, 'out/main/index.js'))
