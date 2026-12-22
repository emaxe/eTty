import os from 'os'
import { shell } from 'electron'
import log from 'electron-log'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'

const OPEN_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

/**
 * Register app-level IPC handlers.
 * @param {Electron.IpcMain} ipcMain
 * @param {{ appService?: import('../services/app-service.js').AppService }} deps
 */
export function registerAppHandlers(ipcMain, { appService } = {}) {
  ipcMain.handle(IPC_CHANNELS.APP_HOMEDIR, () => os.homedir())

  // Перезапуск после импорта настроек: часть конфига читается только при старте, а живой renderer
  // хранит свою копию и перезаписал бы импортированную. Намерение идёт через общий путь
  // закрытия (#7): сначала согласование несохранённых файлов, relaunch — только после разрешения.
  ipcMain.on(IPC_CHANNELS.APP_RELAUNCH, () => {
    if (!appService?.requestRelaunch) {
      log.error('app:relaunch requested without appService')
      return
    }
    appService.requestRelaunch()
  })

  ipcMain.handle(IPC_CHANNELS.APP_OPEN_EXTERNAL, async (_, filePath) => {
    const { error } = await shell.openPath(filePath)
    if (error) log.error('app:open-external failed:', error)
    return { success: !error, error }
  })

  // Ссылки из терминала — в системный браузер; допускаем только безопасные схемы.
  ipcMain.handle(IPC_CHANNELS.APP_OPEN_URL, async (_, url) => {
    try {
      const { protocol } = new URL(url)
      if (!OPEN_URL_PROTOCOLS.has(protocol)) return { success: false, error: `Unsupported protocol: ${protocol}` }
      await shell.openExternal(url)
      return { success: true }
    } catch (err) {
      log.error('app:open-url failed:', err)
      return { success: false, error: err.message }
    }
  })
}
