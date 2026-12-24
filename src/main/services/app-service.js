import { app, BrowserWindow, Menu, dialog, nativeTheme } from 'electron'
import log from 'electron-log'
import { autoUpdater } from 'electron-updater'
import { join } from 'path'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'
import { AppCloseController, EXPORT_TAB_STATE_EXPRESSION } from './app-close-controller.js'
import { WINDOW_DEFAULTS } from '../window-state.js'

/**
 * Manages application lifecycle: window, menu, state persistence, updater.
 */
export class AppService {
  /**
   * @param {Object} deps
   * @param {import('../pty-manager').PtyManager} deps.ptyManager
   * @param {import('../file-manager').FileManager} deps.fileManager
   * @param {import('../history-manager').HistoryManager} deps.historyManager
   * @param {import('../agent-service').AgentService} deps.agentService
   * @param {Object} deps.tabState
   * @param {Function} deps.loadSettings
   * @param {Function} deps.saveSettings
   * @param {import('../ssh/ssh-connection-master-registry.js').SshConnectionMasterRegistry} [deps.sshConnectionMasters]
   * @param {Function} [deps.createWindowState] Windows-only factory, called after app.whenReady()
   */
  constructor({ ptyManager, fileManager, historyManager, agentService, tabState, loadSettings, saveSettings, sshConnectionMasters, createWindowState }) {
    this._ptyManager = ptyManager
    this._fileManager = fileManager
    this._historyManager = historyManager
    this._agentService = agentService
    this._tabState = tabState
    this._loadSettings = loadSettings
    this._saveSettings = saveSettings
    this._sshConnectionMasters = sshConnectionMasters
    this._createWindowState = createWindowState
    this._mainWindow = null
    this._closeController = new AppCloseController({
      getWindow: () => this._mainWindow,
      app,
      log,
      dialog: {
        chooseQuitWithoutSaving: (win) => dialog.showMessageBoxSync(win, {
          type: 'warning',
          title: 'Закрытие eTty',
          message: 'Окно не отвечает или ещё не готово. Выйти с потерей несохранённых изменений?',
          buttons: ['Отмена', 'Выйти с потерей изменений'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        }) === 1,
        showError: (title, message) => dialog.showErrorBox(title, message),
      },
      saveState: (win) => this._saveTabStateForClose(win),
      teardown: () => this._teardownResources(),
    })
  }

  createWindow() {
    const isMac = process.platform === 'darwin'
    const windowState = this._createWindowState?.()
    const loaded = windowState?.load()
    const mainWindow = new BrowserWindow({
      ...WINDOW_DEFAULTS,
      ...loaded?.options,
      // On Windows the window is hidden until window-state settles its bounds
      // and the renderer is ready, so the first frame has the restored size.
      ...(windowState ? { show: false } : {}),
      frame: false,
      // Фон до первой отрисовки: по системной схеме, чтобы не было белой вспышки на тёмной теме
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#161616' : '#ffffff',
      ...(isMac ? { titleBarStyle: 'hiddenInset' } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    })

    const load = () => process.env.ELECTRON_RENDERER_URL
      ? mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
      : mainWindow.loadFile(join(__dirname, '../renderer/index.html'))

    if (windowState) {
      // Windows: observe maximize and close before loading the renderer.
      this._mainWindow = mainWindow
      this._setupWindowEvents(mainWindow)
      const reveal = windowState.attach(mainWindow, loaded.state)
      load().catch(error => {
        log.warn('window-state: window load failed', error.message)
        reveal()
      })
    } else {
      // Preserve the existing creation and show sequence on macOS/Linux.
      load()
      this._mainWindow = mainWindow
      this._setupWindowEvents(mainWindow)
    }
    this._buildMenu()
    return mainWindow
  }

  get mainWindow() { return this._mainWindow }
  get activeCloseRequestId(){return this._closeController.activeRequestId}
  get grantedCloseRequestId(){return this._closeController.grantedRequestId}

  _setupWindowEvents(mainWindow) {
    mainWindow.on('enter-full-screen', () => {
      mainWindow.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE, true)
    })
    mainWindow.on('leave-full-screen', () => {
      mainWindow.webContents.send(IPC_CHANNELS.WINDOW_FULLSCREEN_CHANGE, false)
    })

    mainWindow.on('maximize', () => {
      mainWindow.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGE, true)
    })
    mainWindow.on('unmaximize', () => {
      mainWindow.webContents.send(IPC_CHANNELS.WINDOW_MAXIMIZED_CHANGE, false)
    })

    mainWindow.on('close', (e) => {
      this._closeController.requestWindowClose(e, mainWindow)
    })
  }

  async _saveTabStateForClose(window) {
    if (!window || window.isDestroyed?.()) return
    const wc = window.webContents
    if (!wc || wc.isDestroyed?.()) return
    await this._historyManager.mergeAllTabsToGlobal(this._ptyManager)
    if (!window.isDestroyed?.() && !wc.isDestroyed?.()) {
      const tabs = await wc.executeJavaScript(EXPORT_TAB_STATE_EXPRESSION)
      if (Array.isArray(tabs) && tabs.length > 0) {
        await this._tabState.saveTabState(tabs)
      }
    }
  }

  async _teardownResources() {
    const drained = this._ptyManager.killAll()
    this._fileManager.unwatchAll()
    this._sshConnectionMasters?.disposeAll()
    await drained
  }

  async startAgentAutoRefresh() {
    // Pre-warm the agent cache at startup.
    // Manual agents.forceDisabled toggles must never be overwritten by detection.
    try {
      const settings = this._loadSettings ? await this._loadSettings() : null
      const agentsCfg = settings?.config?.agents || settings?.agents || {}
      await this._agentService.refresh(agentsCfg.custom, agentsCfg.launchCommands)
    } catch {}
  }

  startAutoUpdater() {
    autoUpdater.logger = log
    try {
      autoUpdater.checkForUpdatesAndNotify()
    } catch (e) {
      log.info('auto-updater: no update server configured', e.message)
    }
  }

  async _buildMenu() {
    const hasSaved = await this._tabState.hasTabState()
    const template = [
      ...(process.platform === 'darwin' ? [{
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' }
        ]
      }] : []),
      { role: 'editMenu' },
      {
        label: 'Вкладки',
        submenu: [
          {
            label: 'Восстановить вкладки',
            enabled: hasSaved,
            click: () => {
              this._mainWindow.webContents.send(IPC_CHANNELS.TABS_TRIGGER_RESTORE)
            }
          }
        ]
      },
      {
        label: 'Вид',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' }
        ]
      },
      { role: 'windowMenu' }
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }

  rebuildMenu() {
    this._buildMenu()
  }

  handleBeforeQuit(event) {
    return this._closeController.requestBeforeQuit(event)
  }

  requestRelaunch() {
    this._closeController.requestRelaunch()
  }

  quit() {
    this._closeController.requestQuit()
  }
}
