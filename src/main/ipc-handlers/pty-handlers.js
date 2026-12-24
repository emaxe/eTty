import { remoteConnectionKey } from '../../shared/ssh-agent-connection.js'
import { IPC_CHANNELS } from '../../shared/ipc-channels.js'
import { buildSshLaunch } from '../ssh-command.js'
import { PROBE_SCRIPT } from '../ssh/remote-scripts.js'
import { parseProbe } from '../ssh/remote-parse.js'
import { buildTmuxInstallCommand } from '../ssh/tmux-install.js'
import { resolveSshPersistence } from '../../shared/ssh-persistence.js'
import { SshFsProvider } from '../fs/ssh-fs-provider.js'
import { createPathUtils } from '../../shared/path-utils.js'
import { SSH_FS_CONFIG } from '../../shared/ssh-fs-config.js'
import { SSH_SESSION_CONFIG } from '../../shared/ssh-session-config.js'
import log from 'electron-log'
import { readAgentProcesses } from '../agent-process.js'
import { beginTmuxObservation, TMUX_AGENT_STATE_SCRIPT, parseAgentState } from '../ssh/tmux-agent-metadata.js'

/**
 * Спрашивает у tmux состояние панели (cwd, foreground-процесс) и пушит `ssh:session-state`.
 * Вызывается сразу после attach и повторно по запросу renderer (`ssh:session-resync`) — если первый
 * ресинк не удался (tmux не в PATH, таймаут), вкладка с уже запущенным агентом иначе так и
 * осталась бы без панели быстрых команд.
 * @param {number} pid
 * @returns {Promise<boolean>} true — состояние получено и отправлено
 */
export async function resyncTmuxSessionState(pid, { sshSessionRegistry, webContents }) {
  const session = sshSessionRegistry.get(pid)
  const target = sshSessionRegistry.getTmuxTarget(pid)
  if (!session || !target) return false
  const observation = beginTmuxObservation()
  try {
    const result = await session.channel.exec(
      TMUX_AGENT_STATE_SCRIPT,
      [target.socketName, target.sessionName],
      { timeoutMs: SSH_FS_CONFIG.OP_TIMEOUT_MS }
    )
    if (sshSessionRegistry.get(pid) !== session || sshSessionRegistry.getTmuxTarget(pid) !== target || result.code !== 0) return false
    const state = parseAgentState(result.stdout, observation)
    if (!state || webContents.isDestroyed() || (state.agentMetadata && state.agentMetadata.name !== target.sessionName)) return false
    webContents.send(IPC_CHANNELS.SSH_SESSION_STATE, {
      pid, ...state, connectionId: session.connectionId, connectionKey: session.agentConnectionKey,
      ownerOrder: session.agentOwnerOrder,
      sessionName: target.sessionName, socketName: target.socketName
    })
    return true
  } catch (e) {
    log.warn('[PtyHandlers] tmux session-state resync failed', pid, e.message)
    return false
  }
}

/**
 * Ждёт поднятия ControlMaster для сессии `pid`, гонит одноразовый probe (ОС/флавор `stat`/
 * поддержка `find -print0`, см. `ssh/remote-scripts.js`), поднимает `SshFsProvider` и пушит
 * `ssh:fs-ready` в renderer. Переиспользуется и при первом подключении (см. `watchSshFsReadiness`),
 * и при ручном «Повторить» (см. `ssh-handlers.js` — там `sshLaunch` уже недоступен, но и не нужен:
 * весь необходимый контекст канала уже хранится в самом `SshControlChannel`).
 * @param {number} pid
 */
export async function establishSshFs(pid, { sshSessionRegistry, webContents, persistence, sessionName, socketName }) {
  const send = (payload) => {
    if (!webContents.isDestroyed()) {
      webContents.send(IPC_CHANNELS.SSH_FS_READY, { pid, sessionId: pid, ...payload })
    }
  }

  const session = sshSessionRegistry.get(pid)
  if (!session) return false // сессия уже закрылась до старта опроса

  const ready = await session.channel.waitReady({ isCancelled: () => sshSessionRegistry.get(pid) !== session })
  if (sshSessionRegistry.get(pid) !== session) return false // вкладку закрыли/переподключили, пока ждали
  if (!ready) {
    send({ available: false, reason: session.channel.failureReason || 'master-timeout' })
    return false
  }

  // Ресинк cwd/busy персистентной (tmux) сессии сразу после attach — без него вкладка не узнает
  // состояние до следующего промпта (может быть через часы), см. план, Этап 2. Не блокирует и
  // не зависит от FS-проба ниже — отдельная операция по тому же каналу.
  if (persistence === 'tmux' && sessionName) {
    sshSessionRegistry.setTmuxTarget(pid, { socketName: socketName || '', sessionName })
    resyncTmuxSessionState(pid, { sshSessionRegistry, webContents })
  }

  const probeResult = await session.channel.exec(PROBE_SCRIPT, [], { timeoutMs: SSH_FS_CONFIG.PROBE_TIMEOUT_MS })
  if (sshSessionRegistry.get(pid) !== session) return false
  if (probeResult.code !== 0 || !probeResult.stdout.length) {
    log.warn('[PtyHandlers] SSH probe failed', pid, probeResult.error || probeResult.code)
    send({ available: false, reason: 'probe-failed' })
    return false
  }

  const caps = parseProbe(probeResult.stdout.toString('utf-8'))
  if (!caps.home) {
    send({ available: false, reason: 'probe-failed' })
    return false
  }
  sshSessionRegistry.setCaps(pid, caps)

  // Постоянные сессии запрошены, но tmux на сервере не найден — предлагаем установить (с
  // подтверждением на стороне renderer, команда вводится в реальный терминал вкладки, а не
  // выполняется здесь привилегированно — см. tmux-install.js). Молчим, если менеджер пакетов
  // не распознан: без готовой команды предлагать нечего.
  if (persistence === 'tmux' && !caps.tmuxVersion) {
    const installCmd = buildTmuxInstallCommand(caps.pkgManager)
    if (installCmd && !webContents.isDestroyed()) {
      webContents.send(IPC_CHANNELS.SSH_TMUX_MISSING, { pid, installCmd })
    }
  }

  const fsProvider = new SshFsProvider({
    channel: session.channel,
    root: caps.home,
    caps,
    pathUtils: createPathUtils('/')
  })
  sshSessionRegistry.setFsProvider(pid, fsProvider)

  send({ available: true, caps })
  return true
}

/** Предварительные, специфичные для первого подключения проверки (см. `establishSshFs`). */
async function watchSshFsReadiness(pid, { sshSessionRegistry, sshLaunch, webContents, persistence, sessionName, socketName }) {
  const send = (payload) => {
    if (!webContents.isDestroyed()) {
      webContents.send(IPC_CHANNELS.SSH_FS_READY, { pid, sessionId: pid, ...payload })
    }
  }

  if (!sshLaunch.control && !sshLaunch.stdio) {
    send({ available: false, reason: 'socket-path-too-long' })
    return
  }

  await establishSshFs(pid, { sshSessionRegistry, webContents, persistence, sessionName, socketName })
}

/**
 * Register PTY IPC handlers.
 * @param {Electron.IpcMain} ipcMain
 * @param {{
 *   ptyManager: import('../pty-manager').PtyManager,
 *   historyManager: import('../history-manager').HistoryManager,
 *   sshStore: typeof import('../ssh-store.js'),
 *   shellPathResolver: import('../shell-path-resolver').ShellPathResolver,
 *   sshSessionRegistry: import('../ssh/ssh-session-registry.js').SshSessionRegistry
 * }} deps
 */
export function registerPtyHandlers(ipcMain, { ptyManager, historyManager, sshStore, shellPathResolver, sshSessionRegistry }) {
  ipcMain.handle(IPC_CHANNELS.PTY_AGENT_PROCESSES, (event, targets) => readAgentProcesses(event, targets, ptyManager))
  ipcMain.handle(IPC_CHANNELS.PTY_CREATE, async (event, options) => {
    if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }
    const tabId = options.tabId || crypto.randomUUID()

    if (options.ssh?.connectionId) {
      const connection = await sshStore.getConnectionForLaunch(options.ssh.connectionId)
      if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }
      if (!connection) {
        return { error: 'connection-not-found' }
      }
      // Режим ЭТОГО запуска — из панели SSH/tmux (renderer передаёт options.ssh.persistence
      // явно), а не только из сохранённой настройки подключения; connection.persistence
      // остаётся fallback для обратной совместимости (вкладки, восстановленные до этой фичи —
      // см. ssh/ssh-persistence.js).
      const persistence = resolveSshPersistence(options.ssh, connection)
      // Имя сессии — единственная интерполяция данных в текст remote-команды (см.
      // remote-shell-hooks.js) — проверяем ДО buildSshLaunch, а не полагаемся только на
      // проверку внутри билдера, чтобы вернуть понятную ошибку вызывающей стороне.
      if (persistence === 'tmux' && !SSH_SESSION_CONFIG.SESSION_NAME_RE.test(options.ssh.sessionName || '')) {
        return { error: 'invalid-session-name' }
      }
      // PATH может ещё прогреваться после старта — ждём его, а не собираем запуск с null.
      await shellPathResolver.resolve()
      if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }
      const sshLaunch = buildSshLaunch({
        connection,
        resolvedPath: shellPathResolver.getResolvedPath(),
        skipShellIntegration: !!options.ssh.skipShellIntegration,
        sessionName: options.ssh.sessionName || null,
        resumeOnly: options.ssh.resumeOnly === true,
        persistence
      })
      let result
      try {
        result = ptyManager.create({
          ...options, tabId, sshLaunch, webContents: event.sender,
          ssh: { ...options.ssh, persistence }
        })
      } catch (e) {
        log.error('[PtyHandlers] Failed to spawn SSH session', e.message)
        return { error: e.message }
      }
      const registered = sshSessionRegistry.get(result.pid)
      const agentConnectionKey = remoteConnectionKey(connection)
      const agentOwnerOrder = beginTmuxObservation().order
      if (registered) {
        registered.agentConnectionKey = agentConnectionKey
        registered.agentOwnerOrder = agentOwnerOrder
      }
      if (registered) registered.draftIdentity = {connectionId: connection.id, host: connection.host, user: connection.user, port: Number(connection.port || 22)}
      watchSshFsReadiness(result.pid, {
        sshSessionRegistry,
        sshLaunch,
        webContents: event.sender,
        persistence,
        sessionName: options.ssh.sessionName || null,
        socketName: connection.tmuxSocket ?? SSH_SESSION_CONFIG.DEFAULT_SOCKET
      }).catch((e) => log.warn('[PtyHandlers] watchSshFsReadiness failed', e.message))
      // persistence — resolved-значение этого запуска; renderer пишет его в tab.ssh.persistence
      // (self-heal для восстановленных вкладок без явного persistence в tabs-state.json).
      return { ...result, persistence, agentConnectionKey, agentOwnerOrder }
    }

    let historyFile = null
    let initialHistSize = 0

    const shellInfo = ptyManager.resolveLocalShell(options.shell)
    await shellPathResolver.resolve()
    if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }

    // История по вкладкам — только для оболочек с интеграцией (zsh, pwsh, Git Bash); cmd — без неё
    if (shellInfo.historyKind) {
      const kind = shellInfo.historyKind
      await historyManager.ensureHistoryDir()
      if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }
      historyFile = historyManager.getTabHistoryPath(tabId, kind)
      const isRestore = await historyManager.tabHistoryExists(tabId, kind)
      if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }

      if (isRestore) {
        await historyManager.prepareHistoryForRestoredTab(tabId, kind)
      } else {
        await historyManager.prepareHistoryForNewTab(tabId, kind)
      }

      initialHistSize = await historyManager.getFileSize(historyFile)
    }

    if (ptyManager.shuttingDown) return { error: 'shutdown-in-progress' }
    return ptyManager.create({
      ...options,
      tabId,
      historyFile,
      initialHistSize,
      shellInfo,
      webContents: event.sender
    })
  })

  ipcMain.on(IPC_CHANNELS.PTY_WRITE, (_, { pid, data }) => {
    ptyManager.write(pid, data)
  })

  ipcMain.on(IPC_CHANNELS.PTY_RESIZE, (_, { pid, cols, rows }) => {
    ptyManager.resize(pid, cols, rows)
  })

  ipcMain.handle(IPC_CHANNELS.PTY_KILL, async (_, pid) => {
    const session = ptyManager.getSession(pid)
    // Мерж истории — только для локальных сессий с файлом истории (не для SSH).
    // PtyManager owns tmpDir cleanup and native-exit acknowledgement.
    if (session?.tabId && session.historyFile) {
      // Keep the PTY owned while history I/O is pending so killAll can still
      // signal and drain it. A late continuation must not kill a reused PID.
      try {
        await historyManager.mergeTabToGlobal(session.tabId, session.initialHistSize, session.historyKind)
      } finally {
        if (ptyManager.getSession(pid) === session) ptyManager.kill(pid)
      }
    } else {
      ptyManager.kill(pid)
    }
  })
}
