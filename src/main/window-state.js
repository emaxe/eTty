import { readFileSync, writeFileSync, renameSync, rmSync, openSync, closeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

export const WINDOW_DEFAULTS = Object.freeze({ width: 900, height: 600, minWidth: 400, minHeight: 300 })
const VERSION = 1
const isDimension = value => Number.isSafeInteger(value) && value > 0
const valid = state => state && typeof state === 'object' && !Array.isArray(state) &&
  state.version === VERSION && isDimension(state.width) && isDimension(state.height) &&
  typeof state.maximized === 'boolean'

export function normalizeWindowState(saved, workArea) {
  const source = valid(saved) ? saved : { ...WINDOW_DEFAULTS, maximized: false }
  const maxWidth = isDimension(workArea?.width) ? workArea.width : Number.MAX_SAFE_INTEGER
  const maxHeight = isDimension(workArea?.height) ? workArea.height : Number.MAX_SAFE_INTEGER
  const minWidth = Math.min(WINDOW_DEFAULTS.minWidth, maxWidth)
  const minHeight = Math.min(WINDOW_DEFAULTS.minHeight, maxHeight)
  // BrowserWindow and Display.workArea are both DIP; do not multiply by scaleFactor.
  const width = Math.max(minWidth, Math.min(source.width, maxWidth))
  const height = Math.max(minHeight, Math.min(source.height, maxHeight))
  return {
    state: { version: VERSION, width, height, maximized: source.maximized },
    options: { width, height, minWidth, minHeight, ...(source.maximized ? { show: false } : {}) }
  }
}

// The final synchronous write happens on 'closed', before either quit path can
// terminate Electron. Like backup/import-journal.atomicWrite, replace only after
// writing a unique sibling file; no unlink of the previous good record.
export function writeWindowState(file, state, { rename = renameSync } = {}) {
  if (!valid(state)) throw new Error('Invalid window state')
  const staged = file + '.' + randomUUID() + '.tmp'
  let created = false
  try {
    // wx guarantees that this operation owns the temporary path, including
    // when writing subsequently fails (e.g. ENOSPC).
    const fd = openSync(staged, 'wx', 0o600)
    created = true
    try { writeFileSync(fd, JSON.stringify(state)) } finally { closeSync(fd) }
    rename(staged, file)
  } finally {
    if (created) {
      try { rmSync(staged, { force: true }) } catch {}
    }
  }
}

export class WindowState {
  constructor({ file, getWorkArea, log, write = writeWindowState }) {
    this._file = file
    this._getWorkArea = getWorkArea
    this._log = log
    this._write = write
  }

  load() {
    let saved
    try {
      saved = JSON.parse(readFileSync(this._file, 'utf8'))
    } catch (err) {
      if (err.code !== 'ENOENT') this._log?.warn?.('window-state: failed to read', err.message)
    }
    return normalizeWindowState(saved, this._getWorkArea())
  }

  attach(win, initial) {
    let last = { ...initial }
    let pending = null
    const settleSize = () => {
      if (!isDimension(initial.width) || !isDimension(initial.height)) return
      if (typeof win.getNormalBounds !== 'function' || typeof win.setSize !== 'function') return
      try {
        // On Windows at fractional DPI the BrowserWindow constructor adds the
        // non-client frame to the requested DIP size (e.g. +2..3 DIP), so passing
        // saved bounds back verbatim makes the window grow on every restart.
        // Measure the actual difference and pick a nearby request whose resulting
        // bounds match the saved size as closely as Electron's rounding allows.
        const created = win.getNormalBounds()
        const dx = created.width - initial.width
        const dy = created.height - initial.height
        if (dx === 0 && dy === 0) return
        const baseWidth = initial.width - dx
        const baseHeight = initial.height - dy
        let best = null
        for (let dw = -1; dw <= 1; dw++) {
          for (let dh = -1; dh <= 1; dh++) {
            const width = Math.max(1, baseWidth + dw)
            const height = Math.max(1, baseHeight + dh)
            win.setSize(width, height)
            const bounds = win.getNormalBounds()
            const maxError = Math.max(Math.abs(bounds.width - initial.width), Math.abs(bounds.height - initial.height))
            const totalError = Math.abs(bounds.width - initial.width) + Math.abs(bounds.height - initial.height)
            const score = maxError * 100 + totalError * 10 + Math.abs(dw) * 2 + Math.abs(dh)
            if (!best || score < best.score) best = { width, height, score }
            if (maxError === 0) break
          }
        }
        if (best) win.setSize(best.width, best.height)
      } catch (err) {
        this._log?.warn?.('window-state: failed to settle size', err.message)
      }
    }
    settleSize()
    const createdBounds = (() => {
      try { return win.getNormalBounds() } catch { return null }
    })()
    if (createdBounds && isDimension(createdBounds.width) && isDimension(createdBounds.height)) {
      last.width = createdBounds.width
      last.height = createdBounds.height
    }
    let waitingForShow = initial.maximized || (typeof win.isVisible === 'function' && !win.isVisible())
    let disposed = false
    const content = win.webContents
    const capture = (mode = null, queryMode = false) => {
      // Minimized windows can report invalid bounds and lose isMaximized();
      // retain the last non-minimized snapshot. Fullscreen isn't persisted.
      if (disposed || waitingForShow || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return
      const { width, height } = win.getNormalBounds()
      last = {
        ...last,
        ...(isDimension(width) && isDimension(height) ? { width, height } : {}),
        // A resize notification can arrive during a minimize animation. Only
        // explicit mode events (or a live restore/close) update maximized.
        maximized: queryMode ? win.isMaximized() : mode ?? last.maximized
      }
    }
    const safeCapture = (mode, queryMode) => {
      try { capture(mode, queryMode) } catch {}
    }
    const onResize = () => safeCapture()
    const onMaximize = () => safeCapture(true)
    const onUnmaximize = () => safeCapture(false)
    const onRestore = () => safeCapture(null, true)
    const reveal = () => {
      if (!waitingForShow || disposed || win.isDestroyed()) return
      waitingForShow = false
      try {
        if (initial.maximized) {
          // Electron maximize() itself shows a hidden Windows window. Calling
          // show() while a native maximize is pending can display normal bounds.
          win.maximize()
        } else {
          win.show()
        }
      } catch (err) {
        this._log?.warn?.('window-state: failed to reveal', err.message)
        win.show()
        if (initial.maximized) onRestore()
      }
    }
    const onLoadFailure = (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame) reveal()
    }
    const geometryEvents = { resize: onResize, maximize: onMaximize, unmaximize: onUnmaximize, restore: onRestore }
    const onClose = event => {
      // The controller or another listener may veto. Never write here.
      safeCapture(null, true)
      pending = { state: { ...last }, event }
    }
    const cleanup = () => {
      disposed = true
      for (const [name, listener] of Object.entries(geometryEvents)) win.removeListener(name, listener)
      win.removeListener('close', onClose)
      win.removeListener('ready-to-show', reveal)
      content.removeListener('did-fail-load', onLoadFailure)
    }
    const onClosed = () => {
      cleanup()
      if (!pending || pending.event?.defaultPrevented || pending.event?.prevented) return
      try {
        this._write(this._file, pending.state)
      } catch (err) {
        this._log?.warn?.('window-state: failed to save', err.message)
      }
      pending = null
    }
    for (const [name, listener] of Object.entries(geometryEvents)) win.on(name, listener)
    win.on('close', onClose)
    win.once('closed', onClosed)
    if (waitingForShow) {
      win.once('ready-to-show', reveal)
      content.on('did-fail-load', onLoadFailure)
    }
    return reveal
  }
}
