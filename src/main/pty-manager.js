import { spawn } from 'node-pty'
import fs from 'fs'
import os from 'os'
import path from 'path'
import log from 'electron-log'
import { IPC_CHANNELS } from '../shared/ipc-channels.js'
import { AgentOscParser, OSC7501_REPLY } from '../shared/agent-osc.js'
import { SshControlChannel } from './ssh/ssh-control-channel.js'
import { SshStdioChannel } from './ssh/ssh-stdio-channel.js'
import { buildChildEnv } from './env-utils.js'
import { getCommonUserBinDirs, extractPathDirsFromShellProfiles } from './shell-path-resolver.js'
import { resolveWindowsShell, SHELL_KINDS, HISTORY_KIND } from './shell-integration/shell-resolver.js'
import { buildPwshArgs } from './shell-integration/pwsh.js'
import { createGitBashLaunch } from './shell-integration/git-bash.js'

const IS_WIN = process.platform === 'win32'

// Bound shutdown even if a shell ignores SIGHUP; normally native onExit arrives promptly.
const PTY_EXIT_DRAIN_MS = 2000

/**
 * Локальный cwd процесса `ssh` ни на что не влияет — но должен существовать: у подключённой
 * SSH-вкладки `tab.rootPath` это УДАЛЁННЫЙ путь (OSC 7/remoteCwd), и renderer передаёт его сюда
 * при реконнекте и при новой вкладке от активной SSH-вкладки. Без проверки node-pty падает на
 * chdir за ~20 мс с exitCode 1 и пустым выводом («соединение разорвано (код 1)»).
 */
function resolveSshSpawnCwd(cwd) {
  try {
    if (cwd && fs.statSync(cwd).isDirectory()) return cwd
  } catch {
    // нет такого локального каталога (удалённый путь) — падаем на домашний
  }
  return os.homedir()
}

const PROMPT_MAP = {
  short: '%1~ %% ',
  minimal: '> ',
  arrow: '%1~ ❯ '
}

/**
 * Управляет PTY-сессиями (псевдотерминалами) для вкладок.
 * На macOS/Linux каждая вкладка получает изолированную zsh-сессию с собственными
 * ZDOTDIR и HISTFILE (история, OSC 7/133 хуки). На Windows оболочка выбирается настройкой
 * `terminal.shell` (по умолчанию PowerShell): pwsh/powershell и Git Bash получают те же хуки
 * и историю по вкладкам (shell-integration/), cmd.exe и произвольный shell — без интеграции.
 */
export class PtyManager {
  /** @param {{ shellPathResolver, sshSessionRegistry: import('./ssh/ssh-session-registry.js').SshSessionRegistry }} deps */
  constructor({ shellPathResolver, sshSessionRegistry, now = () => globalThis.performance?.now?.() ?? Date.now() }) {
    /** @type {Map<number, {pty, webContents, tabId: string, historyFile: string|null, initialHistSize: number, tmpDir: string|null, isSsh: boolean}>} */
    this.sessions = new Map()
    this._pendingExits = new Map()
    this._shutdownDrain = null
    this._shuttingDown = false
    this._shellPathResolver = shellPathResolver
    this._sshSessionRegistry = sshSessionRegistry
    this._now = now
  }

  get shuttingDown() { return this._shuttingDown }

  /**
   * Определяет оболочку локальной вкладки и вид её истории — до `create()`, чтобы вызывающий
   * подготовил файл истории нужного вида.
   * @param {string} [shellSetting] — `terminal.shell`
   * @returns {{ file: string, kind: string, historyKind: string|null }}
   */
  resolveLocalShell(shellSetting) {
    if (IS_WIN) {
      const { file, kind, fellBack } = resolveWindowsShell(shellSetting)
      if (fellBack) log.warn(`[PtyManager] shell "${shellSetting}" недоступен, используется ${file}`)
      return { file, kind, historyKind: HISTORY_KIND[kind] || null }
    }
    return { file: this._shellPathResolver.getDefaultShell(), kind: SHELL_KINDS.ZSH, historyKind: HISTORY_KIND[SHELL_KINDS.ZSH] }
  }

  /**
   * Создаёт временный ZDOTDIR с кастомными .zshenv и .zshrc.
   * .zshenv — восстанавливает оригинальный ZDOTDIR, загружает ~/.zshenv и переключает ZDOTDIR обратно на tmpDir
   * .zshrc — убирает подменённый ZDOTDIR (чтобы curl-инсталляторы писали в настоящий ~/.zshrc),
   *          загружает ~/.zprofile, ~/.zshrc, ~/.zlogin + авто-синхронизирует PATH + хуки OSC 7/133
   * @param {string|null} historyFile — путь к HISTFILE для этой сессии
   * @param {string} [promptStyle]
   * @returns {string} путь к временной директории ZDOTDIR
   */
  _createZdotdir(historyFile, promptStyle) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'etty-'))
    const home = os.homedir()
    const candidateBins = [
      ...getCommonUserBinDirs(home, 'darwin'),
      ...extractPathDirsFromShellProfiles(home)
    ]
    const uniqueBinsLiteral = [...new Set(candidateBins)]
      .map((dir) => `"${dir.replace(/"/g, '\\"')}"`)
      .join(' ')

    fs.writeFileSync(
      path.join(tmpDir, '.zshenv'),
      [
        `if [[ -n "$ETTY_ORIG_ZDOTDIR" ]]; then`,
        `  export ZDOTDIR="$ETTY_ORIG_ZDOTDIR"`,
        `else`,
        `  unset ZDOTDIR`,
        `fi`,
        `unset ETTY_ORIG_ZDOTDIR`,
        `[[ -f "\${ZDOTDIR:-$HOME}/.zshenv" ]] && builtin source "\${ZDOTDIR:-$HOME}/.zshenv"`,
        `ETTY_USER_ZDOTDIR="$ZDOTDIR"`,
        `ZDOTDIR="${tmpDir}"`
      ].join('\n') + '\n'
    )

    const historyLines = historyFile
      ? [
          `HISTFILE="${historyFile}"`,
          `HISTSIZE=5000`,
          `SAVEHIST=5000`,
          `setopt INC_APPEND_HISTORY`,
          `setopt HIST_IGNORE_DUPS`,
          `setopt HIST_IGNORE_SPACE`
        ]
      : []

    fs.writeFileSync(
      path.join(tmpDir, '.zshrc'),
      [
        `if [[ -n "$ETTY_USER_ZDOTDIR" ]]; then`,
        `  export ZDOTDIR="$ETTY_USER_ZDOTDIR"`,
        `else`,
        `  unset ZDOTDIR`,
        `fi`,
        `unset ETTY_USER_ZDOTDIR`,
        `[[ -f "\${ZDOTDIR:-$HOME}/.zprofile" ]] && builtin source "\${ZDOTDIR:-$HOME}/.zprofile"`,
        `[[ -f "\${ZDOTDIR:-$HOME}/.zshrc" ]] && builtin source "\${ZDOTDIR:-$HOME}/.zshrc"`,
        `[[ -f "\${ZDOTDIR:-$HOME}/.zlogin" ]] && builtin source "\${ZDOTDIR:-$HOME}/.zlogin"`,
        `PROMPT_EOL_MARK=""`,
        ...historyLines,
        `autoload -Uz add-zsh-hook`,
        `_etty_sync_path() {`,
        `  local d`,
        `  for d in ${uniqueBinsLiteral}; do`,
        `    if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then`,
        `      export PATH="$d:$PATH"`,
        `    fi`,
        `  done`,
        `  rehash 2>/dev/null`,
        `}`,
        `_etty_cwd() { printf '\\033]7;file://%s\\007' "$PWD"; }`,
        `_etty_preexec() { printf '\\033]133;C\\007' }`,
        `_etty_precmd_state() { printf '\\033]133;A\\007' }`,
        // OSC 6973: путь к node текущего шелла (по нему renderer определяет версию без поллинга)
        `_etty_node() { printf '\\033]6973;node=%s\\007' "\${commands[node]}" }`,
        `add-zsh-hook precmd _etty_sync_path`,
        `add-zsh-hook precmd _etty_cwd`,
        `add-zsh-hook preexec _etty_preexec`,
        `add-zsh-hook precmd _etty_precmd_state`,
        `add-zsh-hook precmd _etty_node`,
        `_etty_sync_path`,
        `_etty_cwd`,
        `_etty_node`,
        ...(PROMPT_MAP[promptStyle] ? [`PROMPT='${PROMPT_MAP[promptStyle]}'`] : [])
      ].join('\n') + '\n'
    )

    return tmpDir
  }

  /**
   * Запускает новую сессию в изолированном PTY: локальный shell (zsh на macOS/Linux,
   * cmd.exe на Windows), либо — если передан `sshLaunch` (см. `ssh-command.js`) — SSH-сессию
   * к удалённому хосту через системный `ssh`. Для SSH-сессий с доступным ControlMaster
   * (`sshLaunch.control`) дополнительно поднимает `SshControlChannel` — служебный канал для
   * операций удалённой ФС (Этап 4), регистрируемый в `sshSessionRegistry` по pid PTY.
   * @param {object} params
   * @param {{file: string, args: string[], env: object, tmpDir: string|null,
   *   control: {dir: string, path: string, target: string, port: number}|null}} [params.sshLaunch]
   * @returns {{pid: number, shellKind: string|null}} — PID процесса и вид локальной оболочки (null для SSH)
   */
  create({ cols, rows, cwd, webContents, tabId, historyFile, initialHistSize, promptStyle, sshLaunch, ssh, shellInfo }) {
    if (this._shuttingDown) {
      // Ownership transfers at create(), even for a rejected prepared launch.
      this._rmDirSafe(sshLaunch?.tmpDir, 'tmpDir on shutdown')
      this._rmDirSafe(sshLaunch?.control?.dir, 'controlDir on shutdown')
      throw new Error('shutdown-in-progress')
    }
    const isWin = IS_WIN
    const isSsh = !!sshLaunch

    let spawnFile, spawnArgs, env, tmpDir
    let shellKind = null
    let historyKind = null

    if (isSsh) {
      spawnFile = sshLaunch.file
      spawnArgs = sshLaunch.args
      env = sshLaunch.env
      tmpDir = sshLaunch.tmpDir
    } else {
      const shell = shellInfo || this.resolveLocalShell()
      shellKind = shell.kind
      historyKind = shell.historyKind
      spawnFile = shell.file
      spawnArgs = []
      tmpDir = null
      const overrides = {
        PATH: this._shellPathResolver.getResolvedPath()
          || process.env.PATH
          || (isWin ? '' : '/usr/bin:/bin:/usr/sbin:/sbin')
      }
      if (shell.kind === SHELL_KINDS.ZSH) {
        tmpDir = this._createZdotdir(historyFile, promptStyle)
        if (process.env.ZDOTDIR) {
          overrides.ETTY_ORIG_ZDOTDIR = process.env.ZDOTDIR
        }
        overrides.ZDOTDIR = tmpDir
        overrides.LANG = process.env.LANG || 'en_US.UTF-8'
        overrides.LC_CTYPE = process.env.LC_CTYPE || 'en_US.UTF-8'
      } else if (shell.kind === SHELL_KINDS.PWSH || shell.kind === SHELL_KINDS.POWERSHELL) {
        spawnArgs = buildPwshArgs({ historyFile, promptStyle })
      } else if (shell.kind === SHELL_KINDS.GITBASH) {
        const launch = createGitBashLaunch({ historyFile, promptStyle })
        tmpDir = launch.tmpDir
        spawnArgs = launch.args
      }
      env = buildChildEnv(process.env, overrides)
    }

    let ptyProcess
    try {
      ptyProcess = spawn(spawnFile, spawnArgs, {
        name: 'xterm-256color',
        cols: cols || 80,
        rows: rows || 24,
        cwd: isSsh ? resolveSshSpawnCwd(cwd) : cwd,
        env
      })
    } catch (error) {
      // No channel/PTY owns these per-launch resources yet.
      this._rmDirSafe(tmpDir, 'tmpDir on spawn failure')
      if (isSsh) this._rmDirSafe(sshLaunch.control?.dir, 'controlDir on spawn failure')
      throw error
    }
    let resolveExit
    const exited = new Promise(resolve => { resolveExit = resolve })
    this._pendingExits.set(ptyProcess, exited)

    if (isSsh && (sshLaunch.control || sshLaunch.stdio)) {
      const channel = sshLaunch.control
        ? new SshControlChannel({
            sshFile: sshLaunch.file,
            target: sshLaunch.control.target,
            port: sshLaunch.control.port,
            controlPath: sshLaunch.control.path,
            controlDir: sshLaunch.control.dir
          })
        : new SshStdioChannel(sshLaunch.stdio)
      // Канал сам владеет жизненным циклом controlDir (создаёт/чистит при dispose()) —
      // PtyManager отдельно этот каталог не отслеживает. connectionId — чтобы панель SSH/tmux
      // могла найти и «одолжить» уже живой канал этой вкладки вместо подъёма отдельного
      // панельного мастера (см. SshConnectionMasterRegistry.acquire()).
      this._sshSessionRegistry.register(ptyProcess.pid, channel, ssh?.connectionId ?? null)
    }

    const session = {
      pty: ptyProcess,
      webContents,
      tabId,
      historyFile: isSsh ? null : historyFile,
      historyKind: isSsh ? null : historyKind,
      initialHistSize: initialHistSize || 0,
      tmpDir,
      isSsh,
      alive: true,
      probeParser: null
    }
    this.sessions.set(ptyProcess.pid, session)
    const ownsPid = () => this.sessions.get(ptyProcess.pid) === session
    const allowOsc7501 = !isSsh || ssh?.persistence === 'off'
    const replyTimes = []
    const replyOsc7501 = () => {
      if (!allowOsc7501 || !session.alive || sessionEnded || this._shuttingDown || !ownsPid()) return
      if (!webContents || (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed())) return
      const now = this._now()
      while (replyTimes.length && now - replyTimes[0] >= 1000) replyTimes.shift()
      if (replyTimes.length >= 4) return
      replyTimes.push(now)
      try {
        session.pty.write(OSC7501_REPLY)
      } catch {
        // A reply failure must never interrupt the original PTY data path.
      }
    }
    let sessionEnded = false
    if (allowOsc7501) {
      session.probeParser = new AgentOscParser({
        probeOnly: true,
        onOsc: frame => { if (frame.type === 'probe') replyOsc7501() }
      })
    }

    // Batch PTY output: accumulate chunks and flush every ~8 ms.
    // This prevents IPC flooding when TUI apps (Copilot CLI, etc.)
    // redraw the screen at high frequency.
    let dataChunks = []
    let flushTimer = null
    const startedAt = Date.now()

    const flushData = () => {
      if (dataChunks.length > 0 && ownsPid() && !webContents.isDestroyed()) {
        webContents.send(IPC_CHANNELS.PTY_DATA, { pid: ptyProcess.pid, data: dataChunks.join('') })
      }
      dataChunks = []
      flushTimer = null
    }

    ptyProcess.onData((data) => {
      if (!ownsPid()) return
      session.probeParser?.feed(data)
      dataChunks.push(data)
      if (!flushTimer) {
        flushTimer = setTimeout(flushData, 8)
      }
    })

    ptyProcess.onExit(({ exitCode, signal }) => {
      sessionEnded = true
      session.alive = false
      try {
        if (flushTimer) { clearTimeout(flushTimer); flushData() }
        // kill() can have released this exact session before native onExit arrives.
        // Never dispatch an old event against a different PTY which reused the PID.
        if (!ownsPid()) return
        if (isSsh && exitCode !== 0) {
          log.warn('[PtyManager] ssh session exited', {
            pid: ptyProcess.pid, exitCode, signal, lifetimeMs: Date.now() - startedAt,
            sessionName: ssh?.sessionName ?? null, persistence: ssh?.persistence ?? null
          })
        }
        if (!webContents.isDestroyed()) {
          webContents.send(IPC_CHANNELS.PTY_EXIT, { pid: ptyProcess.pid, exitCode, signal })
        }
      } finally {
        this._releaseSession(ptyProcess.pid, session)
        this._pendingExits.delete(ptyProcess)
        resolveExit()
      }
    })

    return { pid: ptyProcess.pid, shellKind }
  }

  _rmDirSafe(dir, label) {
    if (!dir) return
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      log.warn(`pty-manager: failed to cleanup ${label}`, dir, err.message)
    }
  }

  write(pid, data) {
    this.sessions.get(pid)?.pty.write(data)
  }

  getSession(pid) {
    return this.sessions.get(pid) || null
  }

  resize(pid, cols, rows) {
    this.sessions.get(pid)?.pty.resize(cols, rows)
  }

  _releaseSession(pid, session) {
    if (this.sessions.get(pid) !== session) return
    session.alive = false
    session.probeParser?.reset()
    session.probeParser = null
    this.sessions.delete(pid)
    this._sshSessionRegistry.dispose(pid)
    this._rmDirSafe(session.tmpDir, 'tmpDir on release')
  }

  kill(pid) {
    const session = this.sessions.get(pid)
    if (!session) return
    // Keep native exit acknowledgment separately from logical session ownership.
    try { session.pty.kill() } finally { this._releaseSession(pid, session) }
  }

  killAll() {
    if (this._shutdownDrain) return this._shutdownDrain
    // This is called only once closure is irreversible. Close the creation gate
    // synchronously, before killing anything or taking the native-exit snapshot.
    this._shuttingDown = true
    this._shutdownDrain = this._drainNativeExits()
    return this._shutdownDrain
  }

  async _drainNativeExits() {
    for (const pid of this.sessions.keys()) {
      try { this.kill(pid) } catch (error) { log.warn('pty-manager: kill during shutdown failed', error.message) }
    }
    // Native Unix node-pty's exit notification uses a N-API ThreadSafeFunction.
    // Quitting Electron immediately after kill races environment cleanup.
    const pending = [...this._pendingExits.values()]
    if (!pending.length) return
    let timer
    try {
      const drained = await Promise.race([
        Promise.all(pending).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), PTY_EXIT_DRAIN_MS) })
      ])
      if (!drained) log.warn('pty-manager: native exit drain timed out', this._pendingExits.size)
    } finally { clearTimeout(timer) }
  }
}
