import { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'
import { moveWindow } from '../window-move.js'

/**
 * Register window IPC handlers.
 * @param {Electron.IpcMain} ipcMain
 */
export function registerWindowHandlers(ipcMain) {
  ipcMain.handle(IPC_CHANNELS.WINDOW_GET_POSITION, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win.getPosition()
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_GET_BOUNDS, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win.getBounds()
  })

  ipcMain.on(IPC_CHANNELS.WINDOW_MOVE, (event, position) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    moveWindow(win, position)
  })

  ipcMain.on(IPC_CHANNELS.WINDOW_MINIMIZE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win.minimize()
  })

  ipcMain.on(IPC_CHANNELS.WINDOW_MAXIMIZE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    // The custom Windows titlebar uses the same action for Maximize and Restore.
    if (process.platform === 'win32' && win.isMaximized()) win.unmaximize()
    else win.maximize()
  })

  ipcMain.on(IPC_CHANNELS.WINDOW_CLOSE, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win.close()
  })

  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win.isMaximized()
  })
}
