/**
 * Renderer process — bootstrap and orchestration.
 * Initializes DI Container, EventBus, StateStore, and all UI components.
 * All component communication goes through EventBus; state lives in StateStore.
 */
import { enqueueBackgroundData } from './core/background-output.js'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { SearchAddon } from '@xterm/addon-search'
import { TerminalRendererService } from './features/terminal/terminal-renderer.js'
import '@xterm/xterm/css/xterm.css'
import '@fontsource/roboto/400.css'
import '@fontsource/roboto/500.css'
import './styles/tokens.css'
import './styles.css'
import './styles/shell.css'
import './styles/status-bar.css'
import './styles/palette.css'
import './styles/settings.css'
import './styles/sessions.css'
import { AgentMonitor } from './features/sessions/agent-monitor.js'
import { nextAttention, PHASE_LABELS, needsAttention } from './features/sessions/agent-state.js'
import { SessionsDialog } from './features/sessions/sessions-dialog.js'
import { buildSessionRows } from './features/sessions/session-rows.js'
import { resumeSessionRow } from './features/sessions/session-resume.js'
import './components/base/context-menu/context-menu.css'
import './components/base/button/button.css'
import './components/base/modal/modal.css'
import { FileTree } from './file-tree.js'
import { TabBar } from './tab-bar.js'
import { THEMES } from './themes.js'
import { SettingsPage, SUPPORTED_AGENTS } from './settings-page.js'
import { StatusBar } from './status-bar.js'
import { GitPanel } from './features/git/git-panel.js'
import { SshPanel } from './features/ssh/ssh-panel.js'
import { SshTabOverlay } from './features/ssh/ssh-tab-overlay.js'
import { EditorPanel } from './editor-panel.js'
import { EditorDrafts, draftDigest } from './core/editor-drafts.js'
import { stageDraftClose } from './core/draft-batches.js'
import { DraftDialog } from './features/drafts/draft-dialog.js'
import './styles/drafts.css'
import { ProjectSearchDialog } from './project-search.js'
import { NodeVersionDialog } from './node-version-dialog.js'
import { ConfirmDialog } from './confirm-dialog.js'
import { Icons } from './icons.js'
import { hasOpenModal } from './components/base/modal/modal.js'
import { ContextMenu } from './components/base/context-menu/context-menu.js'
import { TERMINAL_CONFIG } from './core/config/terminal-config.js'
import { APP_CONFIG } from './core/config/app-config.js'
import { UI_DIMENSIONS } from './core/config/ui-dimensions.js'
import { TerminalKeyboardHandler } from './features/terminal/terminal-keyboard-handler.js'
import { TerminalTextPaste } from './features/terminal/terminal-text-paste.js'
import { TerminalImagePaste } from './features/terminal/terminal-image-paste.js'
import { showToast } from './components/toast/toast.js'
import { RadialMenu } from './features/radial-menu/radial-menu.js'
import { TouchGestureDetector } from './features/radial-menu/touch-gesture-detector.js'
import { buildRadialLevel, normalizeRadialSettings } from './features/radial-menu/radial-menu-model.js'
import { RADIAL_MENU_CONFIG } from './core/config/radial-menu-config.js'
import { normalizeSwipeSettings, isSwipeGesture, isVerticalSwipe, hasActiveSwipe, swipeAction, shouldSuppressWheel } from './features/terminal/terminal-swipe.js'
import { SWIPE_CONFIG } from './core/config/swipe-config.js'
import { SwipeFlash } from './features/terminal/swipe-flash.js'
import { TerminalOscHandler } from './features/terminal/terminal-osc-handler.js'
import { TerminalWheelHandler } from './features/terminal/terminal-wheel-handler.js'
import { TerminalScrollButton } from './features/terminal/terminal-scroll-button.js'
import { EventBus } from './core/event-bus.js'
import { StateStore } from './core/state-store.js'
import { ElectronApiAdapter } from './core/adapters/electron-api.js'
import { createScopedFsApi } from './core/adapters/scoped-fs-api.js'
import { collectOwnerDocumentEntries } from './core/document-targets.js'
import { WindowCloseGate } from './core/window-close-gate.js'
import { AppContainer } from './core/container.js'
import { createPathsService } from './core/paths.js'
import { ScrollbarActivity } from './core/scrollbar-activity.js'
import { isLightColor } from './core/color-utils.js'
import { deriveUiTokens, applyTokens } from './core/theme-tokens.js'
import { resolveThemeName, watchSystemScheme, isSystemDark } from './core/theme-mode.js'
import { IS_MAC, IS_WIN } from './core/platform.js'
import { ActivityRail } from './features/shell/activity-rail.js'
import { CommandRegistry } from './core/command-registry.js'
import { CommandPalette } from './features/command-palette/command-palette.js'
import { HOTKEYS, matchesHotkey } from './core/hotkeys.js'
import { clampWidth, loadPanelWidths, savePanelWidth } from './core/panel-widths.js'
import { resolveTerminalFont } from './core/terminal-font.js'
import { createShellCommands, dialectForShellKind, DIALECTS } from './core/shell-commands.js'
import { diagnostics } from './core/diagnostics.js'
import { GitStatusService } from './services/git-status-service.js'
import { buildSessionNameBase, pickFreeSessionName } from '../shared/ssh-session-name.js'
import { resolveSshPersistence } from '../shared/ssh-persistence.js'
import { resolveAgentIdByProcess as matchAgentByProcess } from '../shared/agent-command-match.js'

let currentThemeName = 'dark'
let loadedThemes = THEMES
/** @type {TabBar|null} */
let tabBar = null
/** @type {EditorPanel|null} */
let editorPanel = null
/** @type {SshPanel|null} */
let sshPanel = null
let sshPanelPosition = 'off'
/** @type {StateStore|null} */
let appStore = null
/** @type {ResizeObserver|null} */
let resizeObserver = null
let resizeDebounceTimer = null
let newTabPlacement = 'modifierAdjacent'
let tabSwitchHotkey = 'none'
let linkOpenMode = 'cmd-click'
let terminalFont = resolveTerminalFont()
let radialMenuSettings = normalizeRadialSettings(null)
let swipeSettings = normalizeSwipeSettings(null)
/** Сообщает main, нужны ли нативные касания тачпада (меню или свайпы). */
let syncTrackpadNative = () => {}
/** @type {RadialMenu|null} */
let radialMenu = null
let isRestoringTabs = false

/** Применяет стиль индикатора фокуса через data-атрибут на корневом элементе. */
function applyFocusIndicator(style) {
  appStore?.set('ui.focusIndicator', style || 'none')
}

/** Применяет размер статусбара через data-атрибут. */
function applyStatusBarSize(size) {
  appStore?.set('ui.statusBarSize', size || 'compact')
}

/** Применяет тему: обновляет CSS-переменные, терминалы и редактор. */
function applyTheme(themeName) {
  appStore?.set('ui.theme', themeName)
}

/** Применяет позицию панели SSH (left/right/off) — фактическое перемещение DOM см. в подписчике на ssh.panelPosition. */
function applySshPanelPosition(pos) {
  appStore?.set('ssh.panelPosition', pos || 'off')
}

/** Открывает ссылку терминала в системном браузере согласно настройке terminal.linkOpenMode. */
function handleTerminalLink(api, event, uri) {
  const modifier = IS_MAC ? event.metaKey : event.ctrlKey
  if (linkOpenMode === 'cmd-click' && !modifier) return
  api.openUrl(uri)
}

/**
 * Создаёт новую вкладку: Terminal + FitAddon + PTY-сессия.
 * @param {object} [ssh] — { connectionId, label }. Если передан, PTY не создаётся сразу —
 *   вкладка стартует неподключённой, подключение выполняет `connectSshTab()` (main index.js).
 */
async function createTab(api, cwd, tabId, ssh) {
  const term = new Terminal({
    cursorBlink: TERMINAL_CONFIG.CURSOR_BLINK,
    fontSize: terminalFont.fontSize,
    fontFamily: terminalFont.fontFamily,
    lineHeight: terminalFont.lineHeight,
    scrollback: TERMINAL_CONFIG.SCROLLBACK,
    allowProposedApi: TERMINAL_CONFIG.ALLOW_PROPOSED_API,
    linkHandler: { activate: (e, uri) => handleTerminalLink(api, e, uri) },
    theme: loadedThemes[currentThemeName].terminal,
  })

  const fitAddon = new FitAddon()
  term.loadAddon(fitAddon)
  term.loadAddon(new WebLinksAddon((e, uri) => handleTerminalLink(api, e, uri)))
  term.loadAddon(new SearchAddon())

  tabId = tabId || crypto.randomUUID()

  if (ssh) {
    // remoteCwd — последний известный удалённый cwd при восстановлении вкладки (см.
    // tab-bar.js exportState/restore-циклы ниже); не часть ssh.connectionId/label самих по себе.
    const { remoteCwd, ...sshInfo } = ssh
    // Имя tmux-сессии генерируется ОДИН раз здесь, а не при каждом connectSshTab: стабильно при
    // восстановлении вкладки by construction (детерминировано от tabId) и всегда проходит
    // SESSION_NAME_RE. Только для режима tmux — обычная SSH-вкладка (persistence !== 'tmux')
    // имени не получает. Если sessionName уже пришёл (восстановление, наследование по «+») —
    // не трогаем: main сам решает, использовать ли его (см. resolveSshPersistence).
    if (sshInfo.persistence === 'tmux' && !sshInfo.sessionName) {
      const tabIdHex = tabId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || Math.random().toString(16).slice(2, 10)
      sshInfo.sessionName = `${buildSessionNameBase(sshInfo.connectionId)}-${tabIdHex}`.slice(0, 64)
    }
    return { term, fitAddon, pid: null, rootPath: cwd, tabId, ssh: sshInfo, remoteCwd: remoteCwd || null }
  }

  const { config } = await api.settingsLoad()
  const promptStyle = config.terminal?.promptStyle || 'default'
  const shell = config.terminal?.shell || 'auto'
  const { pid, shellKind } = await api.ptyCreate({
    cols: TERMINAL_CONFIG.DEFAULT_COLS,
    rows: TERMINAL_CONFIG.DEFAULT_ROWS,
    cwd,
    tabId,
    promptStyle,
    shell,
  })

  return { term, fitAddon, pid, rootPath: cwd, tabId, shellKind }
}

async function init() {
  const api = new ElectronApiAdapter()

  // Загружаем настройки до инициализации всего остального
  const { config, themes, warnings } = await api.settingsLoad()
  loadedThemes = { ...THEMES, ...themes }
  newTabPlacement = config.terminal?.newTabPlacement || 'modifierAdjacent'
  tabSwitchHotkey = config.terminal?.tabSwitchHotkey || 'none'
  linkOpenMode = config.terminal?.linkOpenMode || 'cmd-click'
  terminalFont = resolveTerminalFont(config.terminal)
  radialMenuSettings = normalizeRadialSettings(config.terminal?.radialMenu)
  swipeSettings = normalizeSwipeSettings(config.terminal)
  if (warnings && warnings.length > 0) {
    console.warn('Settings warnings:', ...warnings)
  }
  if (!config.agents) config.agents = {}
  if (!config.agents.forceDisabled || typeof config.agents.forceDisabled !== 'object') config.agents.forceDisabled = {}
  if (!config.agents.forceEnabled || typeof config.agents.forceEnabled !== 'object' || Array.isArray(config.agents.forceEnabled)) config.agents.forceEnabled = {}
  if (!config.agents.launchCommands || typeof config.agents.launchCommands !== 'object') config.agents.launchCommands = {}
  if (typeof config.agents.proxy !== 'string') config.agents.proxy = ''
  if (typeof config.agents.proxyEnabled !== 'boolean') config.agents.proxyEnabled = false
  if (!config.agents.keyboardModes || typeof config.agents.keyboardModes !== 'object') config.agents.keyboardModes = {}
  for (const agent of SUPPORTED_AGENTS) {
    if (!(agent.id in config.agents.keyboardModes)) {
      config.agents.keyboardModes[agent.id] = (agent.id === 'qwen' || agent.id === 'agento') ? 'ctrl-j' : 'kitty'
    }
    if (typeof config.agents.launchCommands[agent.id] !== 'string') {
      config.agents.launchCommands[agent.id] = ''
    }
  }
  for (const agent of config.agents?.custom || []) {
    if (agent?.id && !(agent.id in config.agents.keyboardModes)) {
      config.agents.keyboardModes[agent.id] = 'kitty'
    }
  }

  // Initialize store with current settings
  appStore = new StateStore({
    ui: {
      theme: resolveThemeName(config.appearance, isSystemDark(), loadedThemes),
      focusIndicator: config.appearance.focusIndicator || 'none',
      statusBarSize: config.appearance.statusBarSize || 'compact',
      sidebarVisible: true,
      editorVisible: false,
      gitPanelVisible: false,
      sshPanelVisible: false,
    },
    settings: {
      collapseChildrenOnClose: config.fileTree?.collapseChildrenOnClose ?? true,
      fileOpenMode: config.fileTree?.fileOpenMode || 'double',
    },
    terminal: {
      newTabPlacement: config.terminal?.newTabPlacement || 'modifierAdjacent',
    },
    agents: {
      keyboardModes: config.agents?.keyboardModes || {},
      forceDisabled: config.agents?.forceDisabled || {},
      forceEnabled: config.agents?.forceEnabled || {},
      launchCommands: config.agents?.launchCommands || {},
      custom: config.agents?.custom || [],
      proxy: config.agents?.proxy || '',
      proxyEnabled: config.agents?.proxyEnabled ?? false,
    },
    quickReplies: {
      items: config.quickReplies?.items || [],
      groups: config.quickReplies?.groups || [],
    },
    git: {
      isRepo: false,
      rootPath: null,
      fileStatuses: {},
      branch: null,
      totalAdditions: 0,
      totalDeletions: 0,
      ignoredTracked: new Set(),
      ignoredPaths: [],
    },
    ssh: {
      panelPosition: config.ssh?.panelPosition || 'off',
      connections: [],
    },
    // Текущий FS-контекст активной вкладки — читает scoped-fs-api.js, обновляется в
    // bus.on('tab.switch')/connectSshTab/onSshFsReady/onPtyExit (см. ниже).
    fs: {
      context: { kind: 'local' },
    }
  })

  // Expose for debugging (remove before production if desired)
  window.__appStore = appStore

  const bus = new EventBus()
  window.__eventBus = bus

  // Theme subscriber — applies CSS variables, updates terminals and editor
  appStore.subscribe((state, path) => {
    if (path === 'ui.theme') {
      const themeName = state.ui.theme
      const theme = loadedThemes[themeName]
      if (!theme) return
      currentThemeName = themeName

      const root = document.documentElement.style
      applyTokens(root, deriveUiTokens(theme.ui))
      // Нативные контролы (select, input, угол скроллбара) на Windows/Linux следуют теме
      root.colorScheme = isLightColor(theme.ui.bg) ? 'light' : 'dark'

      // Git diff — токены подсветки синтаксиса (features/git/diff-highlighter.js)
      if (theme.editor) {
        const e = theme.editor
        root.setProperty('--dt-keyword', e.keyword)
        root.setProperty('--dt-string', e.string)
        root.setProperty('--dt-number', e.number)
        root.setProperty('--dt-comment', e.comment)
        root.setProperty('--dt-function', e.function)
        root.setProperty('--dt-type', e.type)
        root.setProperty('--dt-variable', e.variable)
        root.setProperty('--dt-operator', e.operator)
        root.setProperty('--dt-property', e.property)
        root.setProperty('--dt-tag', e.tag)
        root.setProperty('--dt-attribute', e.attribute)
        root.setProperty('--dt-bracket', e.bracket)
      }

      // Обновить уже открытые терминалы
      if (tabBar) {
        for (const tab of tabBar.tabs) {
          tab.term.options.theme = theme.terminal
        }
      }

      // Обновить тему редактора
      if (editorPanel && theme.editor) {
        editorPanel.setTheme(theme.editor)
      }
    }
  })

  // Focus indicator subscriber
  appStore.subscribe((state, path) => {
    if (path === 'ui.focusIndicator') {
      document.documentElement.dataset.focusStyle = state.ui.focusIndicator || 'none'
    }
  })

  // Status bar size subscriber
  appStore.subscribe((state, path) => {
    if (path === 'ui.statusBarSize') {
      const statusBar = document.getElementById('status-bar')
      if (statusBar) {
        statusBar.dataset.size = state.ui.statusBarSize || 'compact'
      }
      // Оверлеи (git, настройки) и тосты отсчитывают высоту статус-бара от этой переменной
      const sizeKey = (state.ui.statusBarSize || 'compact').toUpperCase()
      const dims = UI_DIMENSIONS.STATUS_BAR[sizeKey] || UI_DIMENSIONS.STATUS_BAR.COMPACT
      document.documentElement.style.setProperty('--statusbar-h', `${dims.HEIGHT}px`)
    }
  })

  applyTheme(resolveThemeName(config.appearance, isSystemDark(), loadedThemes))
  const reapplyThemeFromSettings = () =>
    applyTheme(resolveThemeName(config.appearance, isSystemDark(), loadedThemes))
  const unwatchSystemScheme = watchSystemScheme(() => {
    if (config.appearance?.themeMode === 'auto') reapplyThemeFromSettings()
  })
  applyFocusIndicator(config.appearance.focusIndicator)
  applyStatusBarSize(config.appearance.statusBarSize)

  const terminalContainerEl = document.getElementById('terminal-container')
  const tabBarEl = document.getElementById('tab-bar')
  const fileTreeContainerEl = document.getElementById('file-tree-container')
  const btnUp = document.getElementById('btn-up')
  const btnHome = document.getElementById('btn-home')
  const btnRefreshTree = document.getElementById('btn-refresh-tree')
  const btnToggleHidden = document.getElementById('btn-toggle-hidden')
  const btnSearchProject = document.getElementById('btn-search-project')
  const btnToggleSidebar = document.getElementById('btn-toggle-sidebar')
  const btnSettings = document.getElementById('btn-settings')
  const btnToggleEditor = document.getElementById('btn-toggle-editor')
  const btnToggleSsh = document.getElementById('btn-toggle-ssh')
  const sidebar = document.getElementById('sidebar')
  const resizeHandle = document.getElementById('resize-handle')
  const workspaceEl = document.getElementById('workspace')
  const resizeHandleSsh = document.getElementById('resize-handle-ssh')

  const { cwd: startCwd } = await api.getCwd()

  // — DI Container —
  const container = new AppContainer()
  container.register('store', () => appStore)
  container.register('bus', () => bus)
  container.register('api', () => api)
  container.register('agentMonitor', r => new AgentMonitor({api: r('api'), bus: r('bus'), store: r('store'),
    candidates: () => [...SUPPORTED_AGENTS, ...(config.agents?.custom || [])].map(a => ({id:a.id,bases:[a.id]}))}))
  const agentMonitor = container.resolve('agentMonitor')
  container.register('paths', (r) => createPathsService({
    localSep: r('api').pathSep,
    getContext: () => r('store').get('fs.context')
  }))
  container.register('scopedApi', (r) => createScopedFsApi(api, () => r('store').get('fs.context')))
  container.register('gitStatusService', (r) => new GitStatusService({
    api: r('api'),
    eventBus: r('bus'),
    store: r('store'),
  }))
  container.register('terminalRendererService', (r) => new TerminalRendererService({
    eventBus: r('bus'),
    store: r('store'),
  }))
  const terminalRenderer = container.resolve('terminalRendererService')
  const agentCommands = new Map()
  let lastAgentStatusPayload = null
  let statusBarInstance = null

  const applyAgentCommands = (statusPayload = lastAgentStatusPayload) => {
    if (statusPayload) lastAgentStatusPayload = statusPayload
    for (const agent of SUPPORTED_AGENTS) {
      if (agent.defaultCommand) agentCommands.set(agent.id, agent.defaultCommand)
    }
    const agents = lastAgentStatusPayload?.agents || []
    for (const agent of agents) {
      if (agent?.id && agent?.launchCommand) {
        agentCommands.set(agent.id, agent.launchCommand)
      }
    }
    for (const agent of config.agents?.custom || []) {
      if (agent?.id && agent?.launchCommand) {
        agentCommands.set(agent.id, agent.launchCommand)
      }
    }
    const overrides = config.agents?.launchCommands || {}
    for (const [id, cmd] of Object.entries(overrides)) {
      if (typeof cmd === 'string' && cmd.trim()) {
        agentCommands.set(id, cmd.trim())
      }
    }
  }

  const refreshAgents = async () => {
    try {
      const result = await api.agentsRefresh(config.agents?.custom, config.agents?.launchCommands)
      applyAgentCommands(result)
      if (result && statusBarInstance) {
        statusBarInstance.setAgentsStatus(result)
      }
      return result
    } catch {
      return null
    }
  }

  const getNormalizedProxyUrl = () => {
    const raw = (config.agents?.proxy || '').trim()
    if (!raw) return ''
    return raw.endsWith('/') ? raw : `${raw}/`
  }

  /** Команды оболочки вкладки: SSH — всегда POSIX, локальная — по виду оболочки из pty:create. */
  const commandsFor = (tab) => tab?.ssh
    ? createShellCommands(DIALECTS.POSIX, { platform: 'linux' })
    : createShellCommands(dialectForShellKind(tab?.shellKind), { platform: api.platform })

  const buildAgentCommand = (baseCommand, commands) => {
    const cmd = (baseCommand || '').trim()
    if (!cmd) return ''

    const proxyUrl = config.agents?.proxyEnabled ? getNormalizedProxyUrl() : ''
    if (!proxyUrl) return `${cmd}${commands.eol}`

    return commands.withEnv(
      { http_proxy: proxyUrl, https_proxy: proxyUrl, all_proxy: proxyUrl },
      `${cmd}${commands.eol}`
    )
  }

  /**
   * Сопоставляет foreground-процесс tmux-панели (`pane_current_command` + argv) с id агента eTty.
   * Нужно для восстановленных tmux-вкладок: OSC 133 при re-attach к живой сессии не
   * переизлучается (шелл не перезапускается), поэтому наличие запущенного агента выводим
   * из текущего процесса панели. Само сопоставление — shared/agent-command-match.js.
   * @param {{ command: string, args?: string }} proc
   * @returns {string|null}
   */
  const resolveAgentIdByProcess = (proc) => {
    const candidates = new Map()
    const add = (id, base) => {
      if (!id) return
      const entry = candidates.get(id) || { id, bases: [] }
      if (base) entry.bases.push(base)
      candidates.set(id, entry)
    }
    for (const agent of SUPPORTED_AGENTS) add(agent.id)
    for (const agent of config.agents?.custom || []) add(agent?.id)
    for (const [id, cmd] of agentCommands) {
      const tokens = String(cmd).trim().split(/\s+/).filter(t => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t))
      const firstToken = (tokens[0] || '').replace(/^["']|["']$/g, '')
      if (firstToken) {
        add(id, firstToken.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, ''))
      }
    }
    return matchAgentByProcess({ ...proc }, [...candidates.values()])
  }

  const focusActiveTerminal = () => {
    const tab = tabBar.getActive()
    if (tab) tab.term.focus()
  }

  const writeToPtyActive = (data) => {
    const tab = tabBar.getActive()
    if (tab && tab.pid != null && !tab._processExited) {
      api.ptyWrite(tab.pid, data)
      tab.term.focus()
    }
  }

  /** @param {(commands: ReturnType<typeof createShellCommands>) => string} build */
  const shellCmdToPtyActive = (build) => {
    const tab = tabBar.getActive()
    if (tab && tab.pid != null && !tab._processExited) {
      const commands = commandsFor(tab)
      api.ptyWrite(tab.pid, commands.clearLine + build(commands))
      tab.term.focus()
    }
  }

  appStore.set('editor', { files: [], activePath: null })
  appStore.set('tabs', { items: [], activeIndex: -1 })

  // Register components in DI container
  // Регистрация здесь (не рядом с остальными resolve('confirmDialog') ниже) — FileTree
  // резолвится намного раньше и уже сейчас нуждается в confirmDialog для подтверждения удаления.
  container.register('confirmDialog', () => new ConfirmDialog())
  container.register('drafts', r=>new EditorDrafts({api:r('api'),onStatus:tab=>editorPanel?.updateDraftStatus(tab)}))
  const drafts=container.resolve('drafts')
  await drafts.refresh().catch(()=>{})
  container.register('editorPanel', (r) => new EditorPanel({
    panelEl: document.getElementById('editor-panel'),
    resizeHandleEl: document.getElementById('resize-handle-right'),
    eventBus: r('bus'),
    electronAPI: r('scopedApi'),
    rawApi: r('api'),
    confirmDialog: r('confirmDialog'),
    getActiveCwd: () => container.resolve('tabBar').getActive()?.rootPath || startCwd,
    store: r('store'),
    paths: r('paths'),
    drafts: r('drafts'),
  }))
  container.register('fileTree', (r) => new FileTree(fileTreeContainerEl, { eventBus: r('bus'), api: r('scopedApi'), store: r('store'), confirmDialog: r('confirmDialog'), paths: r('paths') }))

  editorPanel = container.resolve('editorPanel')
  // Apply current theme immediately (applyTheme ran before editorPanel was created)
  const _initialTheme = loadedThemes[currentThemeName]
  if (_initialTheme?.editor) editorPanel.setTheme(_initialTheme.editor)

  const fileTree = container.resolve('fileTree')
  await fileTree.init(startCwd)
  fileTree.setCollapseChildrenOnClose(config.fileTree.collapseChildrenOnClose)
  fileTree.setFileOpenMode(config.fileTree.fileOpenMode || 'double')

  function updateNavButtons() {
    const tab = tabBar.getActive()
    const busy = tab?.isBusy ?? false
    btnUp.disabled = busy || (!!tab?.rootPath && container.resolve('paths').forTab(tab).isRoot(tab.rootPath))
    btnHome.disabled = busy
    fileTree.setIsBusy(busy)
  }

  const syncStatusBarTerminalState = () => {
    const tab = tabBar.getActive()
    // Кнопку ручного сброса busy показываем и для честно-неопределённого состояния:
    // busy выставлен оптимистично (SSH), либо OSC мог быть потерян при усечении буфера фоновой вкладки.
    statusBar.setTerminalState({
      isBusy: !!tab?.isBusy,
      activeAgentId: tab?.activeAgentId || null,
      busyOptimistic: !!(tab?._busyOptimistic || (tab?.isBusy && tab?._oscMaybeLost)),
      isRemote: !!tab?.ssh
    })
  }

  container.register('tabBar', (r) => new TabBar({
    paths: r('paths'),
    tabBarEl,
    terminalContainerEl,
    eventBus: r('bus'),
    store: r('store'),
  }))

  tabBar = container.resolve('tabBar')
  window.__tabBar = tabBar

  // Platform class for CSS
  document.body.classList.add(`platform-${api.platform}`)

  // Оверлейные скроллбары: на macOS системные, на Windows/Linux — ползунок только при прокрутке
  if (!IS_MAC) {
    container.register('scrollbarActivity', () => new ScrollbarActivity())
    container.resolve('scrollbarActivity')
  }

  // Window controls (Windows / Linux)
  if (api.platform !== 'darwin') {
    const btnMinimize = document.getElementById('btn-minimize')
    const btnMaximize = document.getElementById('btn-maximize')
    const btnRestore = document.getElementById('btn-restore')
    const btnClose = document.getElementById('btn-close')

    btnMinimize?.addEventListener('click', () => api.windowMinimize())
    btnMaximize?.addEventListener('click', () => api.windowMaximize())
    btnRestore?.addEventListener('click', () => api.windowMaximize())
    btnClose?.addEventListener('click', () => api.windowClose())

    api.windowIsMaximized().then(isMax => {
      if (isMax) {
        btnMaximize.style.display = 'none'
        btnRestore.style.display = ''
      }
    })

    api.onMaximizedChange((isMaximized) => {
      if (isMaximized) {
        btnMaximize.style.display = 'none'
        btnRestore.style.display = ''
      } else {
        btnMaximize.style.display = ''
        btnRestore.style.display = 'none'
      }
    })
  }

  container.register('terminalScrollButton', (r) => new TerminalScrollButton({
    eventBus: r('bus'),
    container: terminalContainerEl,
  }))
  container.resolve('terminalScrollButton')

  let switchQueue = []
  let switchRunning = false
  const switchIdleWaiters = new Set()

  const notifySwitchIdle = () => {
    if (switchRunning || switchQueue.length > 0) return
    for (const fn of switchIdleWaiters) fn(true)
    switchIdleWaiters.clear()
  }

  const waitForEditorStable = () => {
    if (!switchRunning && switchQueue.length === 0) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        switchIdleWaiters.delete(waiter)
        resolve(false)
      }, APP_CONFIG.EDITOR_SWITCH_STABLE_TIMEOUT_MS)
      const waiter = (ok) => {
        clearTimeout(timer)
        resolve(ok)
      }
      switchIdleWaiters.add(waiter)
    })
  }

  async function handleTabSwitch(tab, prevTab) {
    radialMenu?.hide()
    if (settingsPage.isVisible()) return
    if (!tabBar.tabs.includes(tab)) return
    // Контекст ДО unwatchAll()/setRoot() — иначе последний fsUnwatchDir() прошлой вкладки
    // уйдёт уже в новый ctx. Для SSH без готового удалённого FS (ещё подключается/провалилось)
    // контекст не трогаем вовсе — дерево на секунду сохраняет вид прошлой вкладки, но НЕ
    // показывает чужие данные под видом текущей (тот самый баг, который чинит Этап 0/4).
    const nextCtx = tab.ssh
      ? (tab._sshFsAvailable === true ? { kind: 'ssh', sessionId: tab.pid } : null)
      : { kind: 'local' }
    if (nextCtx) appStore.set('fs.context', nextCtx)
    // Очищаем все watchers перед сменой вкладки
    fileTree.unwatchAll()
    if (prevTab) {
      // Destroy previously suspended editor views to prevent memory leaks
      // when rapidly switching between tabs.
      if (prevTab.editorState?._detachedTabs) {
        for (const [, etab] of prevTab.editorState._detachedTabs) {
          etab.view.destroy()
        }
      }
      prevTab.treeExpandedDirs = fileTree.getExpandedDirs()
      prevTab.treeScrollTop = fileTree.getScrollTop()
      editorPanel.setOwner(prevTab)
      prevTab.editorState = editorPanel.suspendState()
      editorPanel.setOwner(null)
      prevTab.gitPanelVisible = gitPanel.isVisible()
    }
    // Скрыть git-панель без side-effects перед переключением
    if (gitPanel.isVisible()) {
      gitPanel.hideQuiet()
      appStore.set('ui.gitPanelVisible', false)
    }
    if (nextCtx && (tab.rootPath !== fileTree.getCwd() || !fileTree.isSameContext(nextCtx))) {
      await fileTree.setRoot(tab.rootPath, nextCtx)
      if (!tabBar.tabs.includes(tab)) return
      api.fsSetRoot(tab.rootPath, nextCtx)
    } else if (nextCtx) {
      fileTree.collapseAll()
    }
    if (tab.treeExpandedDirs && tab.treeExpandedDirs.size > 0) {
      await fileTree.restoreExpandedDirs(tab.treeExpandedDirs)
      if (!tabBar.tabs.includes(tab)) return
    }
    fileTree.setScrollTop(tab.treeScrollTop || 0)
    // Отложенный обработчик не должен восстанавливать удалённую цель.
    if (!tabBar.tabs.includes(tab)) return
    await editorPanel.restoreState(tab.editorState || null)
    if (!tabBar.tabs.includes(tab)) {
      editorPanel.discardOwnerDocuments(tab)
      return
    }
    editorPanel.setOwner(tab)
    // Восстановить git-панель если она была открыта на этой вкладке
    if (tab.gitPanelVisible) {
      openGitPanelForTab(tab)
      appStore.set('ui.gitPanelVisible', true)
    }
    document.title = tab.termTitle || 'eTty'
    updateNavButtons()
    syncStatusBarTerminalState()
    terminalRenderer.onTabActivated(tab)
    statusBar.updateNow()
    retargetGit(tab)
    // Первый ресинк при attach мог не сработать — пока агент не опознан, спрашиваем ещё раз
    // (ответ придёт в onSshSessionState). Троттлинг, чтобы не дёргать SSH при каждом переключении.
    if (tab.ssh && tab._sshPersistent && tab.pid != null && !tab.activeAgentId
      && Date.now() - (tab._sshResyncAt || 0) > APP_CONFIG.SSH_SESSION_RESYNC_MIN_INTERVAL_MS) {
      tab._sshResyncAt = Date.now()
      api.sshSessionResync(tab.pid).catch(() => {})
    }
    // Lazy connect: восстановленная SSH-вкладка подключается при первом переключении на неё.
    // Не срабатывает во время пакетного восстановления вкладок (isRestoringTabs) — иначе
    // каждая промежуточная addTab()→switchTo() открыла бы реальное SSH-соединение.
    if (!isRestoringTabs && tab.ssh && tab.pid == null && !tab._sshEverConnected && !tab._sshConnecting) {
      connectSshTab(tab)
    }
  }

  async function runTabSwitchQueue() {
    if (switchRunning) return
    switchRunning = true
    try {
      while (switchQueue.length > 0) {
        const { tab, prevTab } = switchQueue.shift()
        try {
          await handleTabSwitch(tab, prevTab)
        } catch (e) {
          console.error('[tab.switch] Failed to switch', e)
        }
      }
    } finally {
      switchRunning = false
      notifySwitchIdle()
    }
  }

  bus.on('tab.switch', ({ tab, prevTab }) => {
    if (prevTab !== tab) prevTab?._textPaste?.invalidate()
    agentMonitor.request(tab)
    switchQueue.push({ tab, prevTab })
    if (!switchRunning) runTabSwitchQueue()
  })

  /**
   * Имена tmux-сессий, занятые ВСЕМИ открытыми вкладками этого подключения — в т.ч. отключёнными
   * (pid не задан): такая вкладка может переподключиться, и если её имя достанется новой вкладке,
   * `new-session -A -D` перехватит сессию.
   */
  function claimedSessionNames(connectionId) {
    return tabBar.tabs
      .filter(t => t.ssh?.connectionId === connectionId && t.ssh.sessionName)
      .map(t => t.ssh.sessionName)
  }

  /**
   * Имя tmux-сессии для подключения/переподключения. По умолчанию — детерминированное от
   * connectionId: «одна постоянная сессия на подключение» — закрыли вкладку, подключились
   * заново (клик в панели SSH или "+") — вернулись в ту же сессию, а не создали пустую новую
   * (см. docs/features/ssh-persistent-sessions/, баг: сессия не находилась после переподключения).
   * Если это имя уже занято ЖИВОЙ вкладкой (в т.ч. при «+ Новая сессия» из панели, передающей
   * `knownNames` — известные с сервера имена) — берём первое свободное `<base>-2`, `-3`, …,
   * иначе `new-session -A -D` у tmux отцепил бы уже открытую вкладку.
   * @param {string} connectionId
   * @param {string[]} [knownNames] — дополнительные занятые имена (сессии с сервера — панель
   *   передаёт актуальный список при «+ Новая сессия», см. features/ssh/ssh-panel.js)
   */
  function pickNewTmuxSessionName(connectionId, knownNames = []) {
    const base = buildSessionNameBase(connectionId)
    const taken = [...claimedSessionNames(connectionId), ...knownNames]
    return pickFreeSessionName(base, taken)
  }

  bus.on('tab.add', async (payload) => {
    if (settingsPage.isVisible() || rendererCloseLocked) return
    const active = tabBar.getActive()
    const cwd = active ? active.rootPath : startCwd
    // Активная SSH-вкладка + "+" → новая вкладка того же подключения (REQ: наследование SSH).
    // persistence — от активной вкладки; для tmux всегда НОВОЕ имя сессии (не переиспользуем
    // текущее — иначе new-session -A -D отцепил бы вкладку-источник).
    // payload.local — явный запрос обычной локальной вкладки (ПКМ по «+», Cmd+Shift+T)
    const sshInherit = active?.ssh && !payload?.local
      ? {
          connectionId: active.ssh.connectionId,
          label: active.ssh.label,
          persistence: active.ssh.persistence,
          sessionName: active.ssh.persistence === 'tmux'
            ? pickNewTmuxSessionName(active.ssh.connectionId, sshPanel.getKnownSessionNames(active.ssh.connectionId))
            : null
        }
      : null
    let tabData
    try {
      tabData = await createTab(api, cwd, null, sshInherit)
    } catch (e) {
      console.error('[tab.add] Failed to create tab', cwd, e.message)
      return
    }
    const modifierPressed = !!(payload?.metaKey || payload?.ctrlKey)
    const placement = newTabPlacement
    let insertIndex = -1
    if (active && placement === 'modifierAdjacent') {
      insertIndex = modifierPressed ? tabBar.activeIndex + 1 : -1
    } else if (active && placement === 'modifierEnd') {
      insertIndex = modifierPressed ? -1 : tabBar.activeIndex + 1
    }
    const tab = tabBar.addTab(tabData, insertIndex)
    tab.isBusy = false
    tab.activeAgentId = null
    setupTabHandlers(tab)
    tab.fitAddon.fit()
    if (sshInherit) connectSshTab(tab)
  })

  // ПКМ по «+»: локальная вкладка или новая вкладка выбранного SSH-подключения
  const addTabMenu = new ContextMenu()
  bus.on('tab.add.menu', ({ x, y }) => {
    if (settingsPage.isVisible() || rendererCloseLocked) return
    const items = [{ label: 'Локальная вкладка', action: () => bus.emit('tab.add', { local: true }) }]
    const connections = sshPanel.getConnections()
    if (connections.length > 0) {
      items.push({ separator: true })
      for (const c of connections) {
        items.push({ label: `SSH: ${c.label}`, action: () => bus.emit('ssh.connect', { connectionId: c.id, forceNew: true }) })
      }
    }
    addTabMenu.show(items, x, y)
  })

  /**
   * Клик по подключению/сессии в SshPanel — новая SSH-вкладка + подключение.
   * @param {{ connectionId: string, persistence?: 'off'|'tmux', sessionName?: string,
   *   knownSessionNames?: string[], forceNew?: boolean }} payload — `persistence`/`sessionName` —
   *   из режима панели (SSH/tmux, клик по конкретной сессии в списке); не заданы — main решает
   *   сам по `connection.persistence` (обратная совместимость, см. ssh/ssh-persistence.js).
   *   `knownSessionNames` — известные с сервера имена сессий (панель передаёт их для
   *   «+ Новая сессия», чтобы не столкнуться с сессией без открытой вкладки).
   *   `forceNew` — «+ Новая сессия»: без `sessionName` это НЕ «подключись к дефолтной сессии»,
   *   а «создай новую со свободным именем».
   */
  const pendingSessionTabs = new Set()
  bus.on('ssh.connect', async ({ connectionId, persistence, sessionName, knownSessionNames, forceNew, resumeOnly = false }) => {
    if (settingsPage.isVisible() || rendererCloseLocked) return
    const connection = sshPanel.getConnection(connectionId)
    if (!connection) return
    // Уже открытая живая вкладка этой же (или дефолтной) сессии — переключаемся на неё вместо
    // второго подключения: иначе new-session -A -D отцепило бы собственную вкладку пользователя
    // (см. план, «важная деталь»). При forceNew без имени дефолтной сессии не подразумевается —
    // иначе вторая «новая» сессия всегда упиралась бы в вкладку с базовым именем.
    const targetName = sessionName || (persistence === 'tmux' && !forceNew ? buildSessionNameBase(connectionId) : null)
    if (targetName) {
      const already = tabBar.tabs.find(t => t.ssh?.connectionId === connectionId && t.ssh.sessionName === targetName && (t.pid != null || resumeOnly))
      if (already) {
        if (resumeOnly && already.pid == null) already.ssh.resumeOnly = true
        tabBar.switchTo(tabBar.tabs.indexOf(already))
        if (resumeOnly && already.pid == null) connectSshTab(already)
        return
      }
    }
    const guard = targetName ? JSON.stringify([connectionId, targetName]) : null
    if (guard && pendingSessionTabs.has(guard)) return
    if (guard) pendingSessionTabs.add(guard)
    try {
      const active = tabBar.getActive()
      const cwd = active ? active.rootPath : startCwd
      let tabData
      try {
        tabData = await createTab(api, cwd, null, {
          connectionId: connection.id,
          label: connection.label,
          resumeOnly,
          persistence,
          sessionName: sessionName || (persistence === 'tmux' ? pickNewTmuxSessionName(connectionId, knownSessionNames) : null)
        })
      } catch (e) {
        console.error('[ssh.connect] Failed to create tab', e.message)
        return
      }
      const tab = tabBar.addTab(tabData)
      tab.isBusy = false
      tab.activeAgentId = null
      setupTabHandlers(tab)
      tab.fitAddon.fit()
      connectSshTab(tab)
    } finally {
      if (guard) pendingSessionTabs.delete(guard)
    }
  })

  // Сессию переименовали из контекстного меню панели (ssh-panel.js) — если у неё есть открытая
  // вкладка, обновляем её sessionName. Без этого следующий реконнект создал бы НОВУЮ пустую
  // сессию под старым (уже не существующим) именем вместо attach к переименованной.
  bus.on('ssh.session.renamed', ({ connectionId, from, to }) => {
    for (const tab of tabBar.tabs.filter(t => t.ssh?.connectionId === connectionId && t.ssh.sessionName === from)) {
      tab.ssh.sessionName = to
      agentMonitor.renameRemote(tab, from, to)
      tabBar.setTabTmux(tab, tab.ssh.persistence === 'tmux')
      tabBar._updateTabLabel(tab)
    }
    tabBar.syncStore()
  })

  // Регистрация вынесена выше (см. рядом с fileTree) — здесь просто резолвим тот же singleton.
  const confirmDialog = container.resolve('confirmDialog')

  const ownerLabel = (owner) => owner?.ssh?.label || owner?.folderName || 'Локальный терминал'

  /** Проверка несохранённых документов перед импортом/откатом настроек с перезапуском. */
  async function getUnsavedDocumentsForRestart() {
    if (!(await waitForEditorStable())) {
      return { ok: false, documents: [], error: 'Дождитесь завершения переключения вкладок и повторите.' }
    }
    const terminalTabs = [...tabBar.tabs]
    const entries = collectOwnerDocumentEntries({
      terminalTabs,
      activeEditorOwner: editorPanel.getOwner(),
      liveTabs: editorPanel.getLiveTabs(),
      getDetachedTabs: owner => owner.editorState?._detachedTabs,
    })
    const dirty = entries.filter(e => e.tab.modified)
    if (dirty.length === 0) return { ok: true, documents: [] }
    const paths = container.resolve('paths').current()
    return {
      ok: false,
      documents: dirty.map(e => {
        const name = paths.basename(e.filePath)
        return `${name} — ${ownerLabel(e.owner)}: ${e.filePath}`
      }),
    }
  }

  let terminalCloseInProgress = false
  let pendingTerminalCloseTargets = null
  const windowCloseGate = new WindowCloseGate()
  let rendererCloseLocked = false
  let rendererClosePreparing = false
  const syncCloseGateFlags = () => {
    rendererCloseLocked = windowCloseGate.locked
    rendererClosePreparing = windowCloseGate.preparing
  }

  const detachTabTerminalHandlers = (tab) => {
    try { tab._keyboardHandler?.detach?.() } catch { /* detached */ }
    try { tab._wheelHandler?.detach?.() } catch { /* detached */ }
    try { tab._textPaste?.detach?.() } catch { /* detached */ }
    try { tab._imagePaste?.detach?.() } catch { /* detached */ }
    try { tab._oscHandler?.detach?.() } catch { /* detached */ }
    try { tab._radialGesture?.detach?.() } catch { /* detached */ }
  }

  const markExitedLocalTab = (tab, exitCode) => {
    tab._processExited = true
    tab._exitCode = exitCode
    detachTabTerminalHandlers(tab)
    if (tab.pid != null) {
      tab.pid = null
      tabBar.syncStore()
    }
    if (tab.isBusy) {
      tab.isBusy = false
      tab._busyOptimistic = false
      tab.activeAgentId = null
      syncStatusBarTerminalState()
      updateNavButtons()
    }
  }

  const destroyTerminalTabResources = (tab) => {
    if (tab._writeRaf) {
      cancelAnimationFrame(tab._writeRaf)
      tab._writeRaf = null
      tab._writeBuffer = null
    }
    detachTabTerminalHandlers(tab)
    if (rendererCloseLocked) {
      // Закрытие уже согласовано в рамках выхода — владелец очищается ниже.
    }
    for(const entry of collectOwnerDocumentEntries({terminalTabs:[tab],activeEditorOwner:editorPanel.getOwner(),liveTabs:editorPanel.getLiveTabs()}))drafts.close(entry.tab,false)
    editorPanel.discardOwnerDocuments(tab)
    tab._sshOverlay?.destroy()
    tab._sshOverlay = null
  }

  // Низкоуровневое удаление уже согласованных вкладок. Не эмитит события закрытия.
  const removeTerminalTabsNow = (targets, { killPty = true, closeWindowOnEmpty = true } = {}) => {
    const liveTargets = targets.filter(t => tabBar.tabs.includes(t))
    if (liveTargets.length === 0) return false
    const activeBefore = tabBar.getActive()
    const activeWasTarget = liveTargets.includes(activeBefore)
    const firstIndex = Math.min(...liveTargets.map(t => tabBar.tabs.indexOf(t)).filter(i => i >= 0))
    const ptyInfo = new Map()

    for (const tab of liveTargets) {
      const idx = tabBar.tabs.indexOf(tab)
      if (idx < 0) continue
      const pid = killPty && !tab._ptyKilled ? tab.pid : null
      if (pid != null) {
        diagnostics.forgetPty(pid)
        tab._ptyKilled = true
        tab.pid = null
        ptyInfo.set(tab, { pid, persistent: !!(tab._sshPersistent && tab.ssh), connectionId: tab.ssh?.connectionId })
      }
      agentMonitor.remove(tab)
      destroyTerminalTabResources(tab)
      tabBar.removeTab(idx, { switchToSurvivor: false, closeWindowOnEmpty: false })
    }

    for (const [tab, info] of ptyInfo) {
      api.ptyKill(info.pid)
      if (info.persistent) bus.emit('ssh.session.activity', { connectionId: info.connectionId })
    }

    if (tabBar.tabs.length === 0) {
      if (closeWindowOnEmpty) window.close()
      return true
    }
    if (activeWasTarget) {
      const survivorIndex = Math.min(firstIndex, tabBar.tabs.length - 1)
      tabBar.switchTo(survivorIndex)
    }
    return true
  }

  const requestCloseTabs = async (payload = {}) => {
    if (settingsPage.isVisible()) return false
    if (rendererCloseLocked || rendererClosePreparing || terminalCloseInProgress) return false

    const rawTargets = Array.isArray(payload.tabs) && payload.tabs.length
      ? payload.tabs
      : payload.tab
        ? [payload.tab]
        : payload.index != null
          ? [tabBar.tabs[payload.index]]
          : []
    const seen = new Set()
    const targets = []
    for (const tab of rawTargets) {
      if (!tab || seen.has(tab)) continue
      if (!tabBar.tabs.includes(tab)) continue
      seen.add(tab)
      targets.push(tab)
    }
    if (targets.length === 0) return false

    terminalCloseInProgress = true
    pendingTerminalCloseTargets = new Set(targets)
    try {
      // Персистентная (tmux) SSH-вкладка не подтверждается: закрытие — это detach, а не kill.
      const busyTabs = targets.filter(t => t.isBusy && !t._sshPersistent)
      if (busyTabs.length > 0) {
        let message
        if (targets.length === 1) {
          const agentLabel = SUPPORTED_AGENTS.find(a => a.id === targets[0].activeAgentId)?.label
          message = agentLabel
            ? `В этой вкладке выполняется активный процесс (${agentLabel}). Закрыть вкладку?`
            : 'В этой вкладке выполняется активный процесс. Закрыть вкладку?'
        } else {
          message = `Среди закрываемых вкладок ${busyTabs.length} с активным процессом. Закрыть всё равно?`
        }
        const confirmed = await confirmDialog.open({
          title: targets.length === 1 ? 'Закрыть вкладку?' : 'Закрыть вкладки?',
          message,
        })
        if (!confirmed) {
          focusActiveTerminal()
          return false
        }
      }

      const stable = await waitForEditorStable()
      if (!stable) {
        focusActiveTerminal()
        return false
      }
      const liveTargets = targets.filter(t => tabBar.tabs.includes(t))
      if (liveTargets.length === 0) return false

      const collectEntries = () => collectOwnerDocumentEntries({
        terminalTabs: liveTargets,
        activeEditorOwner: editorPanel.getOwner(),
        liveTabs: editorPanel.getLiveTabs(),
        getDetachedTabs: owner => owner.editorState?._detachedTabs,
      })
      const entries = collectEntries()
      const snapshots = entries.length > 0
        ? editorPanel.createCloseSnapshots(entries, {
            getOwnerLabel: ownerLabel,
            isOwnerAlive: owner => tabBar.tabs.includes(owner),
          })
        : []
      const compositionCurrent = () => {
        if (!liveTargets.every(t => tabBar.tabs.includes(t))) return false
        const now = collectEntries()
        if (now.length !== entries.length) return false
        const byTab = new Map(entries.map(e => [e.tab, e]))
        return now.every(e => {
          const prev = byTab.get(e.tab)
          return !!prev && prev.owner === e.owner && prev.filePath === e.filePath
        })
      }
      if (!compositionCurrent()) return false

      if (snapshots.length > 0) {
        const result = await editorPanel.prepareCloseSnapshots(snapshots, { compositionCurrent })
        if (!result.ok) {
          focusActiveTerminal()
          return false
        }
        if (!snapshots.every(s => s.isCurrent()) || !compositionCurrent()) {
          focusActiveTerminal()
          return false
        }
      }

      // Все решения приняты и версии актуальны — удаляем синхронно, без await до удаления.
      for(const entry of entries)drafts.close(entry.tab,true)
      return removeTerminalTabsNow(liveTargets)
    } finally {
      terminalCloseInProgress = false
      pendingTerminalCloseTargets = null
    }
  }

  // Низкоуровневое событие и пользовательский запрос идут в одну подготовку закрытия.
  bus.on('tab.close', (payload = {}) => {
    if (settingsPage.isVisible()) return
    return requestCloseTabs(payload)
  })

  bus.on('tab.close.request', (payload = {}) => {
    if (settingsPage.isVisible()) return
    return requestCloseTabs(payload)
  })

  // Страница настроек
  container.register('settingsPage', (r) => new SettingsPage({
    eventBus: r('bus'),
    onClose: () => {
      btnSettings.classList.remove('active')
      tabBar.disabled = false
      focusActiveTerminal()
    },
    api: r('api'),
    confirmDialog: r('confirmDialog'),
    checkRestartReady: () => getUnsavedDocumentsForRestart(),
    drafts: r('drafts'),
  }))
  const settingsPage = container.resolve('settingsPage')
  await settingsPage.init()

  container.register('gitPanel', (r) => new GitPanel({
    paths: r('paths'),
    overlayEl: document.getElementById('git-overlay'),
    onClose: () => {
      appStore.set('ui.gitPanelVisible', false)
      statusBar.updateNow()
      focusActiveTerminal()
    },
    eventBus: r('bus'),
    store: r('store'),
    api: r('api'),
    confirmDialog: r('confirmDialog'),
  }))
  const gitPanel = container.resolve('gitPanel')

  /**
   * Открывает git-панель для данной вкладки. SSH-вкладка работает с удалённым репозиторием
   * через ssh-канал (git-runner), как только готова удалённая ФС; до этого — уведомление.
   */
  function openGitPanelForTab(tab) {
    if (!tab) return
    if (tab.ssh) {
      if (tab._sshFsAvailable !== true) {
        gitPanel.showUnavailable('Удалённая сессия ещё не готова — git станет доступен после подключения')
        return
      }
      gitPanel.show(tab.rootPath, { kind: 'ssh', sessionId: tab.pid })
      return
    }
    gitPanel.show(tab.rootPath)
  }

  /**
   * Направляет git-сервис (ветка, статусы дерева, gutter) на репозиторий активной вкладки:
   * локальный путь либо удалённый (ssh-ctx). Вызывается при переключении вкладки и при каждой
   * смене cwd/готовности удалённой ФС. Дебаунс — OSC 7 приходит на каждый промпт.
   */
  var _retargetGitTimer = null
  function retargetGit(tab, { immediate = true } = {}) {
    clearTimeout(_retargetGitTimer)
    const apply = () => {
      if (!tab || tabBar.getActive() !== tab) return
      if (tab.ssh) {
        if (tab._sshFsAvailable === true && tab.pid != null && tab.rootPath) {
          gitStatusService.setRootPath(tab.rootPath, { kind: 'ssh', sessionId: tab.pid })
        } else {
          // Удалённая ФС ещё не готова: локальный rootPath SSH-вкладки — не её репозиторий
          gitStatusService.setRootPath(null)
        }
        return
      }
      gitStatusService.setRootPath(tab.rootPath || null)
    }
    if (immediate) apply()
    else _retargetGitTimer = setTimeout(apply, 300)
  }

  container.register('sshPanel', (r) => new SshPanel({
    panelEl: document.getElementById('ssh-panel'),
    resizeHandleEl: resizeHandleSsh,
    eventBus: r('bus'),
    store: r('store'),
    api: r('api'),
    confirmDialog: r('confirmDialog'),
    beginRemoteRefresh: connection => agentMonitor.beginRemoteRefresh(connection),
    applyRemoteRefresh: (request, connection, sessions) => agentMonitor.applyRemoteRefresh(request, connection, sessions),
    initialMode: config.ssh?.panelMode === 'tmux' ? 'tmux' : 'ssh',
    onModeChange: (mode) => {
      if (!config.ssh) config.ssh = {}
      config.ssh.panelMode = mode
      api.settingsSave(config)
    },
    onClose: () => appStore.set('ui.sshPanelVisible', false),
  }))
  sshPanel = container.resolve('sshPanel')
  // Список подключений нужен сразу — для восстановления SSH-вкладок и наследования по "+",
  // даже если панель ни разу не открывалась пользователем в этой сессии.
  await sshPanel.refresh()

  container.register('projectSearch', (r) => new ProjectSearchDialog({
    eventBus: r('bus'),
    api: r('api'),
    store: r('store'),
    getActiveCwd: () => container.resolve('tabBar').getActive()?.rootPath || startCwd,
    onClose: () => focusActiveTerminal(),
  }))
  const projectSearch = container.resolve('projectSearch')

  container.register('nodeVersionDialog', (r) => new NodeVersionDialog({
    paths: r('paths'),
    api: r('api'),
    confirmDialog: r('confirmDialog'),
    getContext: () => {
      const tab = container.resolve('tabBar').getActive()
      return {
        cwd: tab?.rootPath || startCwd,
        ctx: tab?.ssh ? { kind: 'ssh', sessionId: tab.pid } : { kind: 'local' },
        isSsh: !!tab?.ssh,
        currentVersion: tab?.nodeVersion || null,
        shellCtx: tab ? tabShellCtx(tab) : undefined,
      }
    },
    // Переключение — командой в терминал вкладки: менять версию нужно в её шелле (PATH),
    // а не в одноразовом процессе. Следующий промпт пришлёт новый путь к node (OSC 6973).
    onUseVersion: (manager, version) => {
      const tab = container.resolve('tabBar').getActive()
      if (!tab || tab.pid == null) return { ok: false, reason: 'Нет активного терминала' }
      if (tab.isBusy) return { ok: false, reason: 'Терминал занят — дождитесь завершения команды' }
      if (!/^[\w.*/-]+$/.test(version) || version.startsWith('-')) return { ok: false, reason: 'Некорректная версия' }
      const commands = commandsFor(tab)
      const command = commands.useNode(manager, version)
      if (!command) return { ok: false, reason: `Менеджер версий «${manager}» не поддерживает переключение в этой оболочке` }
      // clearLine (Ctrl+U / Esc) — очистить уже набранный в строке текст перед командой
      api.ptyWrite(tab.pid, `${commands.clearLine}${command}${commands.eol}`)
      return { ok: true }
    },
    onClose: () => focusActiveTerminal(),
  }))
  const nodeVersionDialog = container.resolve('nodeVersionDialog')

  bus.on('search.show', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    projectSearch.show()
  })

  bus.on('node-version:dialog:open', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    nodeVersionDialog.show()
  })

  const launchAgentInActiveTab = (agentId) => {
    const tab = tabBar.getActive()
    if (!tab || tab.isBusy || tab.pid == null || tab._processExited) return

    const command = buildAgentCommand(agentCommands.get(agentId), commandsFor(tab))
    if (!command) return

    tab.activeAgentId = agentId
    api.ptyWrite(tab.pid, command)
    // OSC 133 не приходит с SSH-вкладок без инжектированных хуков (см. Этап 2 плана) —
    // без оптимистичного busy панель быстрых команд никогда бы не появилась. Честный
    // OSC 133 (если хуки всё-таки заработали) перекрывает это состояние в onBusyChange.
    if (tab.ssh || tab._sshHooksMissing) {
      tab.isBusy = true
      tab._busyOptimistic = true
    }
    syncStatusBarTerminalState()
    tab.term.focus()
  }

  /**
   * Назначает агента активным по double-click из StatusBar.
   * Используется когда терминал занят (busy), но агент не был определён автоматически
   * через OSC 133 (например, запущен вручную или через другое приложение).
   * Не отправляет команду в PTY — только декларативно устанавливает activeAgentId,
   * чтобы StatusBar показал быстрые команды (quick replies) этого агента.
   * Для SSH-вкладок (см. launchAgentInActiveTab) работает и без предшествующего busy —
   * там честного OSC 133 может не быть вовсе.
   */
  const selectAgentAsActive = (agentId) => {
    const tab = tabBar.getActive()
    if (!tab) return
    if (!tab.isBusy && !tab.ssh && !tab._sshHooksMissing) return
    const wasBusy = tab.isBusy
    tab.isBusy = true
    if (!wasBusy) tab._busyOptimistic = true
    tab.activeAgentId = agentId
    syncStatusBarTerminalState()
  }

  /**
   * Явный сброс busy, когда он неопределён (крестик в панели быстрых команд, см. StatusBar):
   * оптимистичное состояние SSH-вкладки, либо возможная потеря OSC 133 при усечении буфера.
   */
  const clearOptimisticBusy = () => {
    const tab = tabBar.getActive()
    if (!tab || (!tab._busyOptimistic && !tab._oscMaybeLost)) return
    tab.isBusy = false
    tab._busyOptimistic = false
    tab._oscMaybeLost = false
    tab.activeAgentId = null
    syncStatusBarTerminalState()
    updateNavButtons()
  }

  /** Быстрый ответ агента: вставка в активный терминал как bracketed paste (без Enter). */
  const sendQuickReply = (cmd) => {
    const tab = tabBar.getActive()
    if (!tab || tab.pid == null || tab._processExited) return
    tab.term.focus()
    api.ptyWrite(tab.pid, `\x1b[200~${cmd + ''}\x1b[201~`)
  }

  container.register('statusBar', (r) => new StatusBar({
    paths: r('paths'),
    btnEl: document.getElementById('btn-git-diff'),
    cwdEl: document.getElementById('status-cwd'),
    nodeEl: document.getElementById('status-node'),
    onOpen: () => appStore.set('ui.gitPanelVisible', true),
    onOpenNodeVersion: () => bus.emit('node-version:dialog:open'),
    agentsContainerEl: document.getElementById('status-agents'),
    onLaunchAgent: launchAgentInActiveTab,
    onSelectAgent: selectAgentAsActive,
    agentCommandsPanelEl: document.getElementById('agent-commands-panel'),
    onAgentCommand: sendQuickReply,
    onClearOptimisticBusy: clearOptimisticBusy,
    proxyToggleEl: document.getElementById('btn-proxy-toggle'),
    onToggleProxy: (enabled) => {
      config.agents.proxyEnabled = enabled
      r('api').settingsSave(config)
    },
    quickReplies: config.quickReplies || { items: [], groups: [] },
    api: r('api'),
    store: r('store'),
  }))
  const statusBar = container.resolve('statusBar')
  statusBarInstance = statusBar

  container.register('radialMenu', () => new RadialMenu({ containerEl: terminalContainerEl }))
  radialMenu = container.resolve('radialMenu')
  container.register('swipeFlash', () => new SwipeFlash({ containerEl: terminalContainerEl }))
  const swipeFlash = container.resolve('swipeFlash')

  /** Радиальное меню по жесту на терминале: повторяет быстрый доступ статусбара. */
  const openRadialMenu = (x, y) => {
    const level = buildRadialLevel(statusBar.getQuickAccessSnapshot(), {
      sendCommand: sendQuickReply,
      launchAgent: launchAgentInActiveTab,
      selectAgent: selectAgentAsActive,
      clearBusy: clearOptimisticBusy,
      getSnapshot: () => statusBar.getQuickAccessSnapshot()
    })
    if (!level.items.length) {
      showToast('Нет доступных агентов или быстрых команд')
      setTimeout(() => showToast(null), RADIAL_MENU_CONFIG.EMPTY_TOAST_MS)
      return
    }
    radialMenu.show(x, y, level)
  }

  /** Жест над терминалом активной вкладки (иначе null): вкладка, в координатах которой он выполнен. */
  const terminalUnderGesture = ({ x, y }) => {
    const tab = tabBar.getActive()
    if (!tab || settingsPage.isVisible()) return null
    const target = document.elementFromPoint(x, y)
    return target && tab.term.element.contains(target) ? tab : null
  }

  /** Тап (радиальное меню): только жест, выбранный в настройках, над терминалом. */
  const handleRadialGesture = (gesture, point) => {
    if (!radialMenuSettings.enabled || gesture !== radialMenuSettings.gesture) return
    if (!terminalUnderGesture(point)) return
    // Системный тап мог успеть выделить слово под курсором
    tabBar.getActive().term.clearSelection()
    openRadialMenu(point.x, point.y)
  }

  // Зажатые модификаторы: нативный жест их не несёт, поэтому следим за клавишами и колесом
  const heldModifiers = { shift: false, alt: false, meta: false, ctrl: false }
  const trackModifiers = (e) => {
    heldModifiers.shift = e.shiftKey
    heldModifiers.alt = e.altKey
    heldModifiers.meta = e.metaKey
    heldModifiers.ctrl = e.ctrlKey
  }
  window.addEventListener('keydown', trackModifiers, true)
  window.addEventListener('keyup', trackModifiers, true)
  window.addEventListener('blur', () => trackModifiers({ shiftKey: false, altKey: false, metaKey: false, ctrlKey: false }))
  // Вертикальный свайп с модификатором уже сработал в текущем касании (гасим и инерцию колеса)
  let swipeEngaged = false

  /** Свайп двумя пальцами над терминалом: стрелки в PTY или переключение вкладки. */
  const handleSwipeGesture = (gesture, point) => {
    const tab = terminalUnderGesture(point)
    if (!tab || radialMenu.isVisible()) return
    const action = swipeAction(gesture, swipeSettings, {
      appCursor: !!tab.term.modes?.applicationCursorKeysMode,
      held: heldModifiers,
      isMac: IS_MAC
    })
    if (!action) return
    if (action.kind === 'arrow' && isVerticalSwipe(gesture)) swipeEngaged = true
    swipeFlash.show(gesture)
    if (action.kind === 'arrow') {
      if (tab.pid != null) api.ptyWrite(tab.pid, action.seq)
    } else {
      tabBar.switchRelative(action.delta)
    }
  }

  /** Жесты тачпада (macOS, из main) и сенсорного экрана. */
  const handleTerminalGesture = (gesture, point) => {
    if (isSwipeGesture(gesture)) handleSwipeGesture(gesture, point)
    else handleRadialGesture(gesture, point)
  }
  api.onTrackpadGesture((payload) => handleTerminalGesture(payload.gesture, payload))

  // Нативные касания нужны, пока включено меню или любой свайп
  syncTrackpadNative = () => api.trackpadSetEnabled(radialMenuSettings.enabled || hasActiveSwipe(swipeSettings))
  syncTrackpadNative()

  // Свайп двумя пальцами не должен ещё и прокручивать терминал: гасим колесо, пока пальцы на
  // тачпаде и недолго после (инерция), для оси, на которой включён свайп
  let twoFingers = false
  let wheelMomentumUntil = 0
  api.onTrackpadTouch(({ fingers }) => {
    const active = fingers >= 2
    if (twoFingers && !active) wheelMomentumUntil = performance.now() + SWIPE_CONFIG.WHEEL_MOMENTUM_MS
    if (active && !twoFingers) swipeEngaged = false
    twoFingers = active
  })
  terminalContainerEl.addEventListener('wheel', (e) => {
    trackModifiers(e)
    if (!shouldSuppressWheel(e, swipeSettings, {
      twoFingers, momentumUntil: wheelMomentumUntil, now: performance.now(), isMac: IS_MAC, engaged: swipeEngaged
    })) return
    e.preventDefault()
    e.stopPropagation()
  }, { capture: true, passive: false })

  statusBar.setAgentConfigs([
    ...SUPPORTED_AGENTS.map(a => ({ id: a.id, label: a.label })),
    ...(config.agents?.custom || [])
  ])
  statusBar.setForceDisabled(config.agents?.forceDisabled || {})
  statusBar.setForceEnabled(config.agents?.forceEnabled || {})
  const agentResult = await refreshAgents()
  if (agentResult) statusBar.setAgentsStatus(agentResult)
  statusBar.setProxyConfig({ proxy: config.agents.proxy || '', enabled: config.agents.proxyEnabled })

  statusBar.start(() => tabBar.getActive()?.rootPath, () => tabBar.getActive()?.nodeVersion)

  const gitStatusService = container.resolve('gitStatusService')
  gitStatusService.setRootPath(startCwd)

  // — Visibility subscribers (must be after component creation) —
  appStore.subscribe((state, path) => {
    if (path === 'ui.sidebarVisible') {
      const visible = state.ui.sidebarVisible
      sidebar.style.display = visible ? '' : 'none'
      resizeHandle.style.display = visible ? '' : 'none'
      btnToggleSidebar.classList.toggle('active', visible)
      tabBar.getActive()?.fitAddon.fit()
    }
  })

  appStore.subscribe((state, path) => {
    if (path === 'ui.editorVisible') {
      const visible = state.ui.editorVisible
      if (visible) {
        editorPanel.show()
      } else {
        editorPanel.hide()
      }
      btnToggleEditor.classList.toggle('active', visible)
    }
  })

  appStore.subscribe((state, path) => {
    if (path === 'ui.gitPanelVisible') {
      const visible = state.ui.gitPanelVisible
      if (visible) {
        openGitPanelForTab(tabBar.getActive())
      } else {
        gitPanel.hide()
      }
    }
  })

  appStore.subscribe((state, path) => {
    if (path === 'ui.sshPanelVisible') {
      const visible = state.ui.sshPanelVisible
      if (visible) sshPanel.show()
      else sshPanel.hide()
      btnToggleSsh.classList.toggle('active', visible)
    }
  })

  // Позиция панели SSH: 'off' скрывает кнопку тулбара и саму панель;
  // 'left'/'right' перемещает panelEl + resizeHandleEl внутри #workspace.
  appStore.subscribe((state, path) => {
    if (path !== 'ssh.panelPosition') return
    const pos = state.ssh.panelPosition
    sshPanelPosition = pos
    const panelEl = sshPanel._panelEl

    if (pos === 'left') {
      workspaceEl.insertBefore(panelEl, sidebar)
      workspaceEl.insertBefore(resizeHandleSsh, sidebar)
      panelEl.classList.remove('pos-right')
      panelEl.classList.add('pos-left')
    } else {
      workspaceEl.appendChild(resizeHandleSsh)
      workspaceEl.appendChild(panelEl)
      panelEl.classList.remove('pos-left')
      panelEl.classList.add('pos-right')
    }

    if (pos === 'off') {
      btnToggleSsh.classList.add('hidden')
      if (appStore.get('ui.sshPanelVisible')) appStore.set('ui.sshPanelVisible', false)
    } else {
      btnToggleSsh.classList.remove('hidden')
    }
  })
  applySshPanelPosition(config.ssh?.panelPosition)

  // — Editor EventBus subscribers —
  bus.on('editor.resize', () => tabBar.getActive()?.fitAddon.fit())
  bus.on('ssh.resize', () => tabBar.getActive()?.fitAddon.fit())
  bus.on('editor.show', () => btnToggleEditor.classList.add('active'))
  bus.on('editor.hide', () => {
    btnToggleEditor.classList.remove('active')
    tabBar.getActive()?.term.focus()
  })
  bus.on('editor.sendToTerminal', (lineRef) => {
    const tab = tabBar.getActive()
    if (tab && tab.pid != null && !tab._processExited) {
      api.ptyWrite(tab.pid, '\x1b[200~' + lineRef + '\x1b[201~')
    }
  })
  // — FileTree EventBus subscribers —
  // intent: { type: 'cd'|'open'|'run', path, name? } — текст строит диалект оболочки вкладки
  bus.on('filetree.shellCmd', async (intent) => {
    const tab = tabBar.getActive()
    if (!tab) return
    const build = (commands) => commands[intent.type](intent.path, intent.name)
    if (tab.isBusy || tab.pid == null || tab._processExited) {
      const tabData = await createTab(api, tab.rootPath || startCwd)
      const newTab = tabBar.addTab(tabData)
      newTab.isBusy = false
      newTab.activeAgentId = null
      setupTabHandlers(newTab)
      newTab.fitAddon.fit()
      api.ptyWrite(newTab.pid, build(commandsFor(newTab)))
    } else {
      const commands = commandsFor(tab)
      api.ptyWrite(tab.pid, commands.clearLine + build(commands))
      tab.term.focus()
    }
  })
  bus.on('filetree.inject', (path) => {
    const tab = tabBar.getActive()
    if (tab && tab.pid != null && !tab._processExited) {
      api.ptyWrite(tab.pid, '\x1b[200~' + path + '\x1b[201~')
      tab.term.focus()
    }
  })
  bus.on('terminal.focus', () => {
    tabBar.getActive()?.term.focus()
  })
  bus.on('filetree.openFile', (path) => {
    if (rendererCloseLocked) return
    editorPanel.openFile(path)
  })
  bus.on('filetree.runInNewTab', async (path) => {
    if (rendererCloseLocked) return
    const tabData = await createTab(api, tabBar.getActive()?.rootPath || startCwd)
    const tab = tabBar.addTab(tabData)
    tab.isBusy = false
    tab.activeAgentId = null
    setupTabHandlers(tab)
    tab.fitAddon.fit()
    api.ptyWrite(tab.pid, path + '\n')
  })

  // — Settings EventBus subscriber —
  bus.on('settings.changed', ({ key, value }) => {
    if (key.startsWith('appearance.')) {
      if (!config.appearance) config.appearance = {}
      config.appearance[key.slice('appearance.'.length)] = value
    }
    if (['appearance.theme', 'appearance.themeMode', 'appearance.themeDark', 'appearance.themeLight'].includes(key)) {
      reapplyThemeFromSettings()
    }
    if (key === 'appearance.focusIndicator') applyFocusIndicator(value)
    if (key === 'appearance.statusBarSize') applyStatusBarSize(value)
    if (key === 'ssh.panelPosition') {
      if (!config.ssh) config.ssh = {}
      config.ssh.panelPosition = value
      applySshPanelPosition(value)
    }
    if (key === 'fileTree.collapseChildrenOnClose') {
      appStore.set('settings.collapseChildrenOnClose', value)
      fileTree.setCollapseChildrenOnClose(value)
    }
    if (key === 'fileTree.fileOpenMode') {
      appStore.set('settings.fileOpenMode', value)
      fileTree.setFileOpenMode(value)
    }
    if (key === 'agents.forceDisabled') {
      if (!config.agents) config.agents = {}
      config.agents.forceDisabled = value
      appStore.set('agents.forceDisabled', value)
      statusBar.setForceDisabled(value)
    }
    if (key === 'agents.forceEnabled') {
      if (!config.agents) config.agents = {}
      config.agents.forceEnabled = value
      appStore.set('agents.forceEnabled', value)
      statusBar.setForceEnabled(value)
    }
    if (key === 'agents.launchCommands') {
      if (!config.agents) config.agents = {}
      config.agents.launchCommands = value
      appStore.set('agents.launchCommands', value)
      applyAgentCommands()
      refreshAgents()
    }
    if (key === 'agents.custom') {
      if (!config.agents) config.agents = {}
      config.agents.custom = value
      appStore.set('agents.custom', value)
      statusBar.setAgentConfigs([
        ...SUPPORTED_AGENTS.map(a => ({ id: a.id, label: a.label })),
        ...(value || [])
      ])
      refreshAgents()
    }
    if (key === 'agents.proxy') {
      config.agents.proxy = value
      statusBar.setProxyConfig({ proxy: config.agents.proxy, enabled: config.agents.proxyEnabled })
    }
    if (key === 'agents.keyboardModes') {
      if (!config.agents) config.agents = {}
      config.agents.keyboardModes = value
    }
    if (key === 'terminal.newTabPlacement') {
      newTabPlacement = value
      appStore.set('terminal.newTabPlacement', value)
    }
    if (key === 'terminal.tabSwitchHotkey') {
      tabSwitchHotkey = value
    }
    if (key === 'terminal.renderer') {
      if (!config.terminal) config.terminal = {}
      config.terminal.renderer = value
      terminalRenderer.setRendererTypeForAll(value)
    }
    if (['terminal.fontSize', 'terminal.lineHeight', 'terminal.fontFamily'].includes(key)) {
      if (!config.terminal) config.terminal = {}
      config.terminal[key.slice('terminal.'.length)] = value
      terminalFont = resolveTerminalFont(config.terminal)
      for (const tab of tabBar.tabs) {
        tab.term.options.fontSize = terminalFont.fontSize
        tab.term.options.lineHeight = terminalFont.lineHeight
        tab.term.options.fontFamily = terminalFont.fontFamily
      }
      tabBar.getActive()?.fitAddon.fit()
    }
    if (key === 'terminal.linkOpenMode') {
      linkOpenMode = value
    }
    if (key === 'terminal.radialMenu') {
      radialMenuSettings = normalizeRadialSettings(value)
      if (!radialMenuSettings.enabled) radialMenu?.hide()
      syncTrackpadNative()
    }
    if (key === 'terminal.swipeVertical' || key === 'terminal.swipeHorizontal' || key === 'terminal.swipeModifier') {
      if (!config.terminal) config.terminal = {}
      config.terminal[key.slice('terminal.'.length)] = value
      swipeSettings = normalizeSwipeSettings(config.terminal)
      syncTrackpadNative()
    }
    if (key === 'terminal.defaultKeyboardMode') {
      if (!config.terminal) config.terminal = {}
      config.terminal.defaultKeyboardMode = value
    }
    if (key === 'quickReplies') {
      config.quickReplies = { items: value.items || [], groups: value.groups || [] }
      appStore.set('quickReplies', config.quickReplies)
      statusBar.setQuickReplies(config.quickReplies)
    }
  })

  btnSettings.addEventListener('click', () => {
    if (settingsPage.isVisible()) {
      settingsPage.hide()
      btnSettings.classList.remove('active')
    } else {
      settingsPage.show()
      btnSettings.classList.add('active')
      tabBar.disabled = true
    }
  })

  api.onAgentsSettingsUpdated(({ forceDisabled }) => {
    config.agents.forceDisabled = forceDisabled
    statusBar.setForceDisabled(forceDisabled)
  })

  // Batched PTY write: accumulate incoming data and flush once per frame
  // to reduce xterm.js parse+render cycles when copilot/agents emit many small chunks.
  function batchedWrite(tab, data) {
    if (!tab._writeBuffer) {
      tab._writeBuffer = []
      tab._writeRaf = requestAnimationFrame(() => {
        const combined = tab._writeBuffer.join('')
        tab._writeBuffer = null
        tab._writeRaf = null
        const t0 = performance.now()
        tab.term.write(combined)
        const dt = performance.now() - t0
        if (dt > 16) {
          console.warn(`[xterm] Slow write: ${dt.toFixed(1)}ms for ${combined.length} chars`)
        }
      })
    }
    tab._writeBuffer.push(data)
  }

  // Глобальные IPC обработчики — маршрутизируют по pid
  api.onPtyData((pid, data) => {
    const tab = tabBar.tabs.find(t => t.pid === pid)
    if (!tab) return
    agentMonitor.data(tab, data)
    if (diagnostics.isRunning) diagnostics.recordPtyData(pid, data.length)
    tab.lastOutputAt = Date.now()
    if (tab._sshOverlay) {
      // Первый байт от PTY — скрываем прелоадер подключения (виден prompt пароля/yes-no от ssh)
      tab._sshOverlay.destroy()
      tab._sshOverlay = null
    }
    if (tab._isActive) {
      batchedWrite(tab, data)
    } else {
      enqueueBackgroundData(tab, data)
    }
    // Avoid reading xterm state on the hot path while diagnostics are disabled.
    if (diagnostics.isRunning) try {
      const buffer = tab.term.buffer?.active
      diagnostics.recordXtermState(pid, buffer?.length || 0, buffer?.cursorY || 0, tab._rendererType || 'canvas')
    } catch (e) { /* ignore */ }
  })

  api.onPtyExit(({ pid, exitCode }) => {
    diagnostics.forgetPty(pid)
    const index = tabBar.tabs.findIndex(t => t.pid === pid)
    if (index >= 0) {
      const tab = tabBar.tabs[index]
      agentMonitor.remove(tab)
      tab._textPaste?.detach()
      tab._wheelHandler?.detach()
      if(tab.ssh)drafts.disconnect(tab)
      if (tab._writeRaf) {
        cancelAnimationFrame(tab._writeRaf)
        tab._writeRaf = null
        tab._writeBuffer = null
      }
      // Процесс завершился во время согласования закрытия: не запускаем авто-реконнект
      // и не создаём новый PID, который затем можно было бы убить в обход решения.
      if (tab.ssh && (pendingTerminalCloseTargets?.has(tab) || rendererCloseLocked)) {
        tab.pid = null
        tab._sshFsAvailable = false
        tab._processExited = true
        tab._exitCode = exitCode
        if (tab._sshHookDetectTimer) {
          clearTimeout(tab._sshHookDetectTimer)
          tab._sshHookDetectTimer = null
        }
        tabBar.syncStore()
        if (tab._sshPersistent) bus.emit('ssh.session.activity', { connectionId: tab.ssh.connectionId })
        if (!tab._sshOverlay) tab._sshOverlay = new SshTabOverlay(tab.container)
        tab._sshOverlay.showError(tab.ssh.label, exitCode, () => connectSshTab(tab))
        return
      }
      // SSH-сессия: не закрываем вкладку, показываем ошибку с возможностью переподключиться
      if (tab.ssh) {
        tab.pid = null
        // Провайдер удалённой ФС жил в SshSessionRegistry по СТАРОМУ pid и уже уничтожен
        // (PtyManager.onExit → sshSessionRegistry.dispose) — новый придёт через ssh:fs-ready
        // при следующем connectSshTab. До тех пор дерево не должно считать сессию доступной.
        tab._sshFsAvailable = false
        tabBar.syncStore()
        if (tab._sshHookDetectTimer) {
          clearTimeout(tab._sshHookDetectTimer)
          tab._sshHookDetectTimer = null
        }
        if (!tab._sshOverlay) tab._sshOverlay = new SshTabOverlay(tab.container)

        // Обрыв/перехват tmux-вкладки меняет число клиентов сессии — панель обновляет индикатор.
        if (tab._sshPersistent) bus.emit('ssh.session.activity', { connectionId: tab.ssh.connectionId })

        if (tab.ssh.resumeOnly && exitCode !== 0) {
          tab._sshOverlay.showError(tab.ssh.label, exitCode, () => connectSshTab(tab))
          return
        }

        // Персистентная сессия, перехваченная другим клиентом (`new-session -A -D` отцепляет
        // прежнего) — локальный ssh получает exitCode 0, а не разрыв. Существующий авто-реконнект
        // ниже требует exitCode !== 0 и на это условие не сработает — отдельная ветка с понятным
        // сообщением вместо «разорвано (код 0)» (см. план, Этап 3).
        if (tab._sshPersistent && exitCode === 0 && tab._sshEverConnected) {
          tab._sshOverlay.showDetached(tab.ssh.label, () => connectSshTab(tab))
          return
        }

        // Инжект хуков (Этап 2) мог конфликтовать с RemoteCommand в ~/.ssh/config пользователя
        // или ForceCommand на сервере — один безусловный реконнект без remote-команды,
        // прежде чем показать ошибку. injectedHooks читается ДО детект-таймаута (8с), поэтому
        // при быстром падении (<3с) достоверно отражает, инжектились ли хуки для ЭТОЙ попытки.
        // В tmux-режиме remote-команда остаётся (см. ssh-command.js: persistence тянет её за
        // собой независимо от хуков) — ретрай лишь выключает OSC/ZDOTDIR-хуки, сама сессия жива.
        const injectedHooks = !tab._sshHooksMissing
        const failedFast = exitCode !== 0
          && tab._sshConnectedAt
          && (Date.now() - tab._sshConnectedAt) < APP_CONFIG.SSH_HOOK_FAIL_FAST_MS
        if (injectedHooks && failedFast && !tab._sshHookRetried) {
          tab._sshHookRetried = true
          connectSshTab(tab, { skipShellIntegration: true })
          return
        }
        // Персистентные (tmux) вкладки иногда быстро падают (exitCode≠0, пустой терминал, без
        // единого байта вывода) именно КОГДА к этому же подключению уже открыта другая вкладка —
        // воспроизведено на практике; пропадает, как только остаётся одна живая вкладка этого
        // подключения, и не решается одной мгновенной попыткой (см. ретрай выше — он тоже может
        // попасть в то же окно). Это не гонка записи общих файлов хуков в $HOME/.cache/etty —
        // проверено адверсариальным стресс-тестом. Один из подтверждённых источников такого
        // симптома — удалённый rootPath активной SSH-вкладки, попавший в локальный cwd `ssh`
        // (исправлено в PtyManager.resolveSshSpawnCwd); повтор С ЗАДЕРЖКОЙ оставлен для
        // остальных быстрых падений — даём несколько попыток, прежде чем показать ошибку насовсем.
        if (tab._sshPersistent && failedFast && (tab._sshTmuxRaceRetries || 0) < APP_CONFIG.SSH_TMUX_RACE_MAX_RETRIES) {
          tab._sshTmuxRaceRetries = (tab._sshTmuxRaceRetries || 0) + 1
          const attempt = tab._sshTmuxRaceRetries
          tab._sshOverlay.showConnecting(tab.ssh.label)
          setTimeout(() => {
            // Пользователь мог сам переподключить/закрыть вкладку, пока мы ждали — не мешаем.
            if (tab.pid == null && tabBar.tabs.includes(tab)) connectSshTab(tab, { isTmuxRaceRetry: true })
          }, APP_CONFIG.SSH_TMUX_RACE_RETRY_DELAY_MS * attempt)
          return
        }
        tab._sshOverlay.showError(tab.ssh.label, exitCode, () => connectSshTab(tab))
        return
      }
      // Локальный shell завершился. Если есть несохранённые правки (или вкладка ждёт
      // решения о закрытии) — не удаляем её в обход решения: помечаем процесс завершённым,
      // пользователь может сохранить файл и закрыть вкладку вручную.
      const pendingClose = pendingTerminalCloseTargets?.has(tab)
      if (pendingClose || rendererCloseLocked || editorPanel.hasModifiedDocumentsForOwner(tab)) {
        markExitedLocalTab(tab, exitCode)
        return
      }
      markExitedLocalTab(tab, exitCode)
      removeTerminalTabsNow([tab])
    }
  })

  /** Пересчитывает fs.context для активной вкладки и (пере)открывает дерево на её корне. */
  function syncActiveFsContext() {
    const tab = tabBar.getActive()
    if (!tab) return
    const ctx = tab.ssh
      ? (tab._sshFsAvailable === true ? { kind: 'ssh', sessionId: tab.pid } : null)
      : { kind: 'local' }
    if (!ctx) return
    appStore.set('fs.context', ctx)
    if (tab.rootPath !== fileTree.getCwd() || !fileTree.isSameContext(ctx)) {
      fileTree.setRoot(tab.rootPath, ctx)
      api.fsSetRoot(tab.rootPath, ctx)
    }
  }

  // Готовность ControlMaster-канала удалённой ФС (см. src/main/ssh/ssh-control-channel.js).
  api.onSshFsReady(({ pid, available, reason, caps }) => {
    const tab = tabBar.tabs.find(t => t.pid === pid)
    if (!tab) return
    tab._sshFsAvailable = available
    tab._sshFsReason = available ? null : (reason || null)
    // caps.tmuxPassthrough — используется в onSshSessionState для решения, доверять ли pane_path
    // как доказательству живых хуков (см. там же).
    if (caps) tab._sshFsCaps = caps
    // Служебный канал поднят = авторизация прошла, tmux-клиент вот-вот подцепится — поздний,
    // более точный сигнал для панели, чем момент ptyCreate (см. connectSshTab).
    if (tab._sshPersistent) bus.emit('ssh.session.activity', { connectionId: tab.ssh.connectionId })
    if (available) {
      // caps.home — стартовый корень удалённого дерева (см. F в плане); remoteCwd сохраняется
      // отдельно, чтобы восстановленная вкладка не «прыгала» обратно в $HOME при реконнекте.
      tab.remoteCwd = tab.remoteCwd || caps?.home || '/'
      tab.rootPath = tab.remoteCwd
      tabBar.syncStore()
    }
    if (tabBar.getActive() === tab) {
      syncActiveFsContext()
      retargetGit(tab)
    }
  })

  // Ресинк персистентной (tmux) сессии сразу после attach (Этап 2) — без него вкладка не знает
  // cwd/busy до следующего промпта. `pathFromOsc` — то, что tmux сам забрал из НАШЕГО OSC 7,
  // рабочий фолбэк, даже когда `markSshHooksAlive` ниже не срабатывает (tmux < 3.3/passthrough
  // недоступен) — тогда `_sshHooksMissing` намеренно остаётся true, чтобы не терять существующий
  // оптимистичный busy-фолбэк.
  api.onSshSessionState((info) => {
    const { pid, currentPath, pathFromOsc, currentCommand, currentArgs } = info
    const tab = tabBar.tabs.find(t => t.pid === pid)
    if (!tab || !tab.ssh || !agentMonitor.isCurrentRemoteEvent(tab, info)) return
    const observed = agentMonitor.remote(tab, currentCommand, currentArgs, info)
    if (info.agentMetadata && !observed) return

    const newPath = currentPath || pathFromOsc
    if (newPath) {
      tab.remoteCwd = newPath
      tab.rootPath = newPath
      tabBar._updateTabLabel(tab)
      if (tabBar.getActive() === tab) {
        syncActiveFsContext()
        retargetGit(tab, { immediate: false })
        updateNavButtons()
      }
    }

    // Признак busy — эвристика: текущая команда панели не похожа на login-shell. Ручной сброс
    // (_busyOptimistic, см. StatusBar._createClearOptimisticBusyButton) остаётся доступен.
    if (!currentCommand) {
      // Команду панели получить не удалось — состояние оставляем как есть (не гадаем).
    } else if (/^-?(zsh|bash|sh|fish|csh|tcsh|dash)$/.test(currentCommand)) {
      // Шелл на переднем плане = панель свободна. Для восстановленной tmux-вкладки это ещё и
      // доказательство, что запущенный ранее агент завершился — снимаем устаревшее состояние,
      // восстановленное из tabs-state.json (applySavedAgentState).
      tab.isBusy = false
      tab._busyOptimistic = false
      tab.activeAgentId = null
      if (tabBar.getActive() === tab) syncStatusBarTerminalState()
    } else {
      tab.isBusy = true
      tab._busyOptimistic = true
      // Восстановление агента: если панель занята известным агентом eTty — назначаем его активным,
      // чтобы вернуть панель быстрых команд (StatusBar) после рестарта.
      const inferredAgentId = resolveAgentIdByProcess({ command: currentCommand, args: currentArgs })
      if (inferredAgentId) tab.activeAgentId = inferredAgentId
      tabBar._updateTabLabel(tab)
      if (tabBar.getActive() === tab) syncStatusBarTerminalState()
    }

    // pane_path (tmux сам забрал его из нашего OSC 7) доказывает, что хуки исполнились —
    // засчитываем это, только если DCS-passthrough вообще доступен (caps из ssh:fs-ready,
    // см. onSshFsReady ниже): иначе OSC 133 наружу всё равно не пройдёт, и снятие
    // _sshHooksMissing здесь лишило бы вкладку оптимистичного busy-фолбэка без замены.
    if (pathFromOsc && tab._sshFsCaps?.tmuxPassthrough) markSshHooksAlive(tab)
  })

  // Постоянные сессии запрошены, но tmux на сервере не найден (Этап 1) — main уже распознал
  // менеджер пакетов и прислал готовую команду (см. tmux-install.js). Ничего не выполняется
  // от имени пользователя без явного согласия; сама команда вводится в ЭТОТ ЖЕ терминал —
  // если нужен sudo-пароль, пользователь вводит его как обычно, вживую.
  api.onSshTmuxMissing(({ pid, installCmd }) => {
    const tab = tabBar.tabs.find(t => t.pid === pid)
    if (!tab || !tab.ssh || tab._sshTmuxInstallOffered) return
    tab._sshTmuxInstallOffered = true
    confirmDialog.open({
      title: 'tmux не найден на сервере',
      message: `На «${tab.ssh.label}» включены постоянные сессии, но tmux не установлен. `
        + `Ввести в этом терминале команду:\n${installCmd}\n\n`
        + 'Если появится запрос пароля sudo — введите его как обычно.',
      confirmText: 'Установить',
      cancelText: 'Не сейчас',
    }).then((confirmed) => {
      if (!confirmed || tab.pid !== pid) return
      api.ptyWrite(pid, installCmd + '\n')
      tab._sshTmuxInstallPending = true
    })
  })

  /**
   * Создаёт и привязывает keyboardHandler/oscHandler для текущего tab.pid, сохраняя ссылки
   * на tab._keyboardHandler/_oscHandler. Вынесено из setupTabHandlers, чтобы переиспользовать
   * при переподключении SSH-вкладки (новый pid — оба хендлера захватывают pid в замыкание
   * при attach() и не видят последующих изменений tab.pid; их `detach()` необратимо обнуляет
   * зависимости из конструктора, так что для смены pid создаём новые инстансы, а не detach+attach).
   */
  /**
   * Отмечает, что инжектированные на SSH-хосте remote-хуки (Этап 2, remote-shell-hooks.js)
   * действительно ожили — снимает детект-таймаут в connectSshTab и оптимистичный fallback (Этап 1).
   */
  function markSshHooksAlive(tab) {
    if (!tab || tab._sshHooksAlive) return
    tab._sshHooksAlive = true
    tab._sshHooksMissing = false
    if (tab._sshHookDetectTimer) {
      clearTimeout(tab._sshHookDetectTimer)
      tab._sshHookDetectTimer = null
    }
  }

  /** ctx для main-процесса: удалённый шелл — через SSH-канал вкладки, локальный — без ctx. */
  function tabShellCtx(tab) {
    return tab.ssh ? { kind: 'ssh', sessionId: tab.pid } : undefined
  }

  /**
   * Обновляет версию node вкладки по пути к бинарю, присланному хуком шелла (OSC 6973 на каждый
   * промпт). Версия из пути (nvm/fnm/asdf) определяется без запуска процесса; для shim'ов и
   * системных установок main спрашивает сам бинарь — не чаще раза в 3 с на вкладку.
   */
  async function updateTabNodeVersion(tab, nodePath) {
    const changed = nodePath !== tab.nodePath
    if (!changed && (tab.nodeVersionSource === 'path' || Date.now() - (tab._nodeResolvedAt || 0) < 3000)) return
    tab.nodePath = nodePath
    tab._nodeResolvedAt = Date.now()

    let resolved = null
    if (nodePath) {
      try { resolved = await api.nodeVersionResolve(nodePath, tabShellCtx(tab)) } catch { /* не критично */ }
    }
    if (tab.nodePath !== nodePath) return // за время запроса путь сменился
    tab.nodeVersion = resolved?.version || null
    tab.nodeVersionSource = resolved?.source || null
    if (tabBar.getActive() === tab) statusBar.setNodeVersion(tab.nodeVersion, null)
  }

  function attachPidHandlers(tab, connection = null, connectionKey, ownerOrder) {
    agentMonitor.attach(tab, connection, connectionKey, ownerOrder)
    // При переподключении освобождаем disposables предыдущего oscHandler (регистрируются
    // на term.parser и не заменяются сами — в отличие от attachCustomKeyEventHandler)
    tab._oscHandler?.detach()
    tab._imagePaste?.detach()
    tab._textPaste?.detach()
    tab._keyboardHandler?.detach()
    tab._wheelHandler?.detach()

    const imagePaste = new TerminalImagePaste({ api, getTab: () => tab, notify: showToast })
    imagePaste.attach(tab.term)
    tab._imagePaste = imagePaste

    const textPaste = IS_WIN ? new TerminalTextPaste({
      getActiveTab: () => tabBar.getActive(),
      readText: () => navigator.clipboard.readText(),
      notify: showToast
    }) : null
    textPaste?.attach(tab)
    tab._textPaste = textPaste

    const keyboardHandler = new TerminalKeyboardHandler(
      { write: (pid, data) => api.ptyWrite(pid, data) },
      (pid) => {
        const t = tabBar.tabs.find(t => t.pid === pid)
        const agentId = t?.activeAgentId
        const defaultMode = config.terminal?.defaultKeyboardMode || 'kitty'
        if (!agentId) return defaultMode
        return config.agents?.keyboardModes?.[agentId] || ((agentId === 'qwen' || agentId === 'agento') ? 'ctrl-j' : defaultMode)
      },
      () => imagePaste.handleCtrlV(),
      textPaste ? () => void textPaste.paste() : null
    )
    keyboardHandler.attach(tab.term, tab.pid)
    tab._keyboardHandler = keyboardHandler

    const wheelHandler = new TerminalWheelHandler({ write: (pid, data) => api.ptyWrite(pid, data) })
    wheelHandler.attach(tab.term, tab.pid, { isTmux: !!tab._sshPersistent })
    tab._wheelHandler = wheelHandler

    tab._radialGesture?.detach()
    const radialGesture = new TouchGestureDetector({
      getSettings: () => radialMenuSettings,
      onGesture: (gesture, point) => {
        if (tabBar.getActive() === tab) handleTerminalGesture(gesture, point)
      }
    })
    radialGesture.attach(tab.term.element)
    tab._radialGesture = radialGesture

    const oscHandler = new TerminalOscHandler({
      parseFileUrl: (url, pid) => {
        const owner = tabBar.tabs.find(t => t.pid === pid)
        return container.resolve('paths').forTab(owner).fromFileUrl(url)
      },
      onCwdChange: (newPath, pid) => {
        const index = tabBar.tabs.findIndex(t => t.pid === pid)
        const changedTab = tabBar.tabs[index]
        if (!changedTab) return

        if (changedTab.ssh) {
          // OSC 7 подтверждает, что инжектированные хуки (Этап 2) ожили. Обновляем
          // remoteCwd/rootPath (без переименования вкладки — см. updateRootPath/label) и,
          // если хуки уже дали доступ к удалённой ФС (Этап 4), синхронизируем дерево.
          markSshHooksAlive(changedTab)
          changedTab.remoteCwd = newPath
          changedTab.rootPath = newPath
          tabBar._updateTabLabel(changedTab)
          if (tabBar.getActive() === changedTab) {
            syncActiveFsContext()
            retargetGit(changedTab, { immediate: false })
            updateNavButtons()
          }
          return
        }

        tabBar.updateRootPath(index, newPath)
        if (tabBar.getActive()?.pid === pid) {
          if (!fileTree.getCwd() || !container.resolve('paths').local.equals(newPath, fileTree.getCwd()) || !fileTree.isSameContext({ kind: 'local' })) {
            fileTree.setRoot(newPath, { kind: 'local' })
            api.fsSetRoot(newPath, { kind: 'local' })
          }
          retargetGit(tabBar.tabs[index], { immediate: false })
          updateNavButtons()
        }
      },
      onNodeChange: (nodePath, pid) => {
        const nodeTab = tabBar.tabs.find(t => t.pid === pid)
        if (nodeTab) updateTabNodeVersion(nodeTab, nodePath)
      },
      onBusyChange: (isBusy, pid, wasBusy) => {
        const targetTab = tabBar.tabs.find(t => t.pid === pid)
        if (!targetTab) return

        targetTab.isBusy = isBusy
        // Честный OSC 133 всегда перекрывает оптимистичное/неопределённое busy (см.
        // launchAgentInActiveTab, onPtyData): если сигнал дошёл, состояние снова достоверно.
        targetTab._busyOptimistic = false
        targetTab._oscMaybeLost = false
        if (targetTab.ssh) markSshHooksAlive(targetTab)
        if (!isBusy) targetTab.activeAgentId = null

        // Установка tmux (см. onSshTmuxMissing ниже) завершилась — команда вернула управление
        // shell'у (busy → done). Не переподключаем молча: установка могла упасть, спросить
        // надёжнее, чем гадать по коду выхода команды через OSC.
        if (targetTab._sshTmuxInstallPending && wasBusy && !isBusy) {
          targetTab._sshTmuxInstallPending = false
          confirmDialog.open({
            title: 'Установка tmux завершена?',
            message: 'Если команда установки отработала успешно — переподключиться и включить постоянные сессии?',
            confirmText: 'Переподключиться',
            cancelText: 'Не сейчас',
          }).then((confirmed) => { if (confirmed) connectSshTab(targetTab) })
        }

        if (wasBusy !== isBusy && tabBar.getActive()?.pid === pid) {
          updateNavButtons()
          syncStatusBarTerminalState()
        }

        // После завершения команды в локальном терминале обновляем статус агентов (с троттлингом),
        // чтобы пакеты, только что установленные через curl/brew/npm, сразу появились в статус-баре.
        if (wasBusy && !isBusy && !targetTab.ssh) {
          const now = Date.now()
          if (now - (targetTab._lastAgentProbeAt || 0) > 2500) {
            targetTab._lastAgentProbeAt = now
            refreshAgents()
          }
        }
      },
    })
    oscHandler.attach(tab.term, tab.pid)
    tab._oscHandler = oscHandler
  }

  function setupTabHandlers(tab) {
    attachPidHandlers(tab)

    // Terminal → PTY data (мёртвый/завершённый shell не принимает ввод)
    tab.term.onData((data) => {
      if (tab.pid == null || tab._processExited) return
      api.ptyWrite(tab.pid, data)
    })

    // Terminal → PTY resize
    tab.term.onResize(({ cols, rows }) => {
      if (tab.pid == null || tab._processExited) return
      api.ptyResize(tab.pid, cols, rows)
    })

    // Title change — only for active tab
    tab.term.onTitleChange((title) => {
      if (tabBar.getActive()?.pid === tab.pid) {
        document.title = title || 'eTty'
      }
    })

    // Terminal renderer (Canvas 2D / WebGL / DOM) with safety & auto-recovery
    terminalRenderer.attach(tab, config.terminal?.renderer || TERMINAL_CONFIG.DEFAULT_RENDERER)
  }

  /**
   * (Пере)подключает SSH-вкладку: создаёт PTY-сессию через существующий pty:create
   * (с ssh.connectionId) и пересоздаёт keyboardHandler/oscHandler под новый pid
   * (см. attachPidHandlers).
   * @param {object} tab
   * @param {{ skipShellIntegration?: boolean, isTmuxRaceRetry?: boolean }} [opts] —
   *   `skipShellIntegration` форсирует ОДНУ попытку без инжекта remote-хуков (Этап 2);
   *   используется авто-реконнектом из onPtyExit при подозрении на конфликт с
   *   RemoteCommand/ForceCommand на сервере. `isTmuxRaceRetry` — этот вызов сам является
   *   отложенным авто-повтором из onPtyExit (см. там же) — не сбрасывает счётчики ретраев,
   *   иначе они бы обнулялись на каждой собственной попытке и ограничение стало бы бессмысленным.
   */
  async function connectSshTab(tab, { skipShellIntegration = false, isTmuxRaceRetry = false } = {}) {
    if (!tab.ssh || tab._sshConnecting) return
    tab._sshConnecting = true
    tab._textPaste?.detach()
    try {
      const connection = sshPanel.getConnection(tab.ssh.connectionId)
      if (!tab._sshOverlay) tab._sshOverlay = new SshTabOverlay(tab.container)

      if (!connection) {
        tab._sshOverlay.showMissing(() => bus.emit('tab.close.request', { tabs: [tab] }))
        return
      }

      tab.ssh.label = connection.label
      tab.folderName = connection.label
      // Режим ЭТОГО запуска — явный tab.ssh.persistence (выбран в панели SSH/tmux при создании
      // вкладки), иначе fallback на connection.persistence (обратная совместимость с
      // восстановленными вкладками/старым кодом панели, см. shared/ssh-persistence.js).
      // Вычисляем заново на каждый (ре)коннект — нужно синхронно, ДО ответа ptyCreate, для
      // распознавания «сессию перехватил другой клиент» (exitCode 0, см. onPtyExit) — то условие,
      // которое обычный auto-reconnect не покрывает (он ждёт exitCode !== 0).
      const resolvedPersistence = resolveSshPersistence(tab.ssh, connection)
      tab.ssh.persistence = resolvedPersistence
      tab._sshPersistent = resolvedPersistence === 'tmux'
      tabBar.setTabTmux(tab, tab._sshPersistent)
      tabBar._updateTabLabel(tab)
      tab._sshOverlay.showConnecting(connection.label)
      tab.term.reset()

      if (tab._sshHookDetectTimer) {
        clearTimeout(tab._sshHookDetectTimer)
        tab._sshHookDetectTimer = null
      }
      // Обычная (не авто-реконнектная) попытка — даём шанс на новый авто-реконнект,
      // если и эта тоже быстро упадёт. Собственные отложенные повторы (isTmuxRaceRetry) не
      // сбрасывают ни этот, ни tmux-race-счётчик ниже — иначе ограничение попыток было бы
      // бессмысленным (обнулялось бы прямо перед использованием).
      if (!skipShellIntegration && !isTmuxRaceRetry) tab._sshHookRetried = false
      if (!isTmuxRaceRetry) tab._sshTmuxRaceRetries = 0

      let result
      try {
        result = await api.ptyCreate({
          cols: tab.term.cols || TERMINAL_CONFIG.DEFAULT_COLS,
          rows: tab.term.rows || TERMINAL_CONFIG.DEFAULT_ROWS,
          cwd: tab.rootPath,
          tabId: tab.tabId,
          ssh: { connectionId: connection.id, skipShellIntegration, sessionName: tab.ssh.sessionName, persistence: resolvedPersistence, resumeOnly: tab.ssh.resumeOnly === true },
        })
      } catch (e) {
        result = { error: e.message }
      }

      if (!result || result.error) {
        console.error('[connectSshTab] Failed to connect', tab.ssh.connectionId, result?.error)
        tab._sshOverlay.showError(connection.label, null, () => connectSshTab(tab))
        return
      }

      tab.pid = result.pid
      tab._sshEverConnected = true
      tab._sshConnectedAt = Date.now()
      tab._sshHooksAlive = false
      // Main — источник истины на случай fallback-разночтения (см. resolveSshPersistence) —
      // маловероятно после resolvedPersistence выше, но самосогласованность важнее допущения.
      if (result.persistence && result.persistence !== tab.ssh.persistence) {
        tab.ssh.persistence = result.persistence
        tab._sshPersistent = result.persistence === 'tmux'
        tabBar.setTabTmux(tab, tab._sshPersistent)
      }
      // Панель SSH/tmux: клиент на сервере появится чуть позже (auth + attach) — панель сама
      // выдерживает паузу и дебаунсит вместе с ssh:fs-ready ниже по цепочке.
      if (tab._sshPersistent) bus.emit('ssh.session.activity', { connectionId: connection.id })
      // Новый pid — предыдущий результат ssh:fs-ready относился к прошлой попытке
      tab._sshFsAvailable = undefined
      tab._sshFsReason = null
      // Новая попытка подключения — если пользователь отказался ставить tmux в прошлый раз,
      // предложение должно появиться снова (сервер мог измениться, или человек передумал).
      tab._sshTmuxInstallOffered = false
      tab._sshTmuxInstallPending = false
      // Хуки отключены для этой попытки (авто-реконнект) либо для подключения целиком —
      // сразу включаем оптимистичный busy (Этап 1), не дожидаясь детект-таймаута.
      tab._sshHooksMissing = tab.ssh.resumeOnly || skipShellIntegration || connection.injectShellIntegration === false
      tabBar.syncStore()
      attachPidHandlers(tab, connection, result.agentConnectionKey, result.agentOwnerOrder)

      if (!tab._sshHooksMissing) {
        const connectedPid = result.pid
        tab._sshHookDetectTimer = setTimeout(() => {
          tab._sshHookDetectTimer = null
          if (!tab._sshHooksAlive && tab.pid === connectedPid) {
            tab._sshHooksMissing = true
          }
        }, APP_CONFIG.SSH_HOOK_DETECT_TIMEOUT_MS)
      }
    } finally {
      tab._sshConnecting = false
    }
  }

  // Expose tab state export for main process (before-quit)
  window.__exportTabState = () => {
    const tabs = tabBar.exportState()
    const activeTab = tabBar.getActive()
    // Attach editor state to each exported tab
    for (const exported of tabs) {
      const tab = tabBar.tabs.find(t => t.tabId === exported.tabId)
      if (tab) {
        if (tab === activeTab) {
          // Active tab — read live state from editor
          exported.editorState = editorPanel.exportEditorState()
          exported.gitPanelVisible = gitPanel.isVisible()
        } else {
          // Inactive tabs — use suspended state (strip _detachedTabs)
          const s = tab.editorState
          if (s) {
            exported.editorState = { files: s.files, activePath: s.activePath, visible: s.visible }
          }
          exported.gitPanelVisible = tab.gitPanelVisible || false
        }
      }
    }
    return tabs
  }

  let rendererClosePrevTabBarDisabled = null

  const restoreRendererCloseUi = () => {
    if (tabBar) tabBar.disabled = !!rendererClosePrevTabBarDisabled
    rendererClosePrevTabBarDisabled = null
    editorPanel?.setEditingLocked(false)
  }

  const grantRendererCloseLock = (requestId) => {
    if (!windowCloseGate.grantLock(requestId)) {
      syncCloseGateFlags()
      return false
    }
    rendererClosePrevTabBarDisabled = tabBar ? !!tabBar.disabled : false
    if (tabBar) tabBar.disabled = true
    editorPanel?.setEditingLocked(true)
    syncCloseGateFlags()
    return true
  }

  const releaseRendererCloseLock = (requestId) => {
    const released = windowCloseGate.releaseLock(requestId)
    if (!released) {
      syncCloseGateFlags()
      return false
    }
    restoreRendererCloseUi()
    drafts.resume()
    syncCloseGateFlags()
    return true
  }

  const cancelRendererClose = (requestId) => {
    const released = windowCloseGate.cancel(requestId)
    if (released) restoreRendererCloseUi()
    syncCloseGateFlags()
    return released
  }

  // Узкая функция подготовки выхода: main вызывает её статическим выражением с
  // внутренним числовым id запроса (как __exportTabState) до финального закрытия.
  window.__prepareWindowClose = async (requestId) => {
    const id = windowCloseGate.begin(requestId)
    if (id == null) {
      syncCloseGateFlags()
      return false
    }
    syncCloseGateFlags()
    if (terminalCloseInProgress) {
      windowCloseGate.finishPreparing(id)
      syncCloseGateFlags()
      return false
    }
    try {
      if (!(await waitForEditorStable())) return false
      if (!windowCloseGate.isCurrent(id)) return false
      if (terminalCloseInProgress) return false

      const terminalTabs = [...tabBar.tabs]
      const collectEntries = () => collectOwnerDocumentEntries({
        terminalTabs,
        activeEditorOwner: editorPanel.getOwner(),
        liveTabs: editorPanel.getLiveTabs(),
        getDetachedTabs: owner => owner.editorState?._detachedTabs,
      })
      const entries = collectEntries()
      const snapshots = entries.length > 0
        ? editorPanel.createCloseSnapshots(entries, {
            getOwnerLabel: ownerLabel,
            isOwnerAlive: owner => tabBar.tabs.includes(owner),
          })
        : []
      const compositionCurrent = () => {
        const nowTabs = tabBar.tabs
        if (nowTabs.length !== terminalTabs.length) return false
        if (!terminalTabs.every((tab, i) => nowTabs[i] === tab)) return false
        const now = collectEntries()
        if (now.length !== entries.length) return false
        const byTab = new Map(entries.map(e => [e.tab, e]))
        return now.every(e => {
          const prev = byTab.get(e.tab)
          return !!prev && prev.owner === e.owner && prev.filePath === e.filePath
        })
      }
      if (!compositionCurrent()) return false

      let discard=false
      if (snapshots.length > 0) {
        const result = await editorPanel.prepareCloseSnapshots(snapshots, { compositionCurrent })
        discard=result.action==='discard'
        if (!windowCloseGate.isCurrent(id)) return false
        if (!result.ok) return false
        if (!snapshots.every(s => s.isCurrent()) || !compositionCurrent()) return false
      }
      if (!windowCloseGate.isCurrent(id)) return false
      // Права на закрытие выданы: до фактического закрытия блокируем правки/новые документы.
      if(!grantRendererCloseLock(id))return false
      if(discard){
        const items=await drafts.settle(entries.map(e=>e.tab))
        if(!windowCloseGate.isCurrent(id)||!compositionCurrent()||!snapshots.every(s=>s.isCurrent())){releaseRendererCloseLock(id);return false}
        const staged = await stageDraftClose(api, id, items, () => windowCloseGate.isCurrent(id) && compositionCurrent() && snapshots.every(s => s.isCurrent()))
        if (!staged.ok) {
          releaseRendererCloseLock(id)
          showToast('Не удалось подготовить очистку черновиков', 'error')
          return false
        }
      }
      return true
    } catch {
      releaseRendererCloseLock(id)
      return false
    } finally {
      windowCloseGate.finishPreparing(id)
      syncCloseGateFlags()
    }
  }

  window.__releaseWindowClose = (requestId) => {
    releaseRendererCloseLock(requestId)
  }

  window.__cancelWindowClose = (requestId) => {
    cancelRendererClose(requestId)
  }

  // Auto-save tab state on changes + periodic flush
  let autoSaveTimeout = null
  let lastAutoSaveAt = 0
  const flushAutoSave = () => {
    if (autoSaveTimeout) {
      clearTimeout(autoSaveTimeout)
      autoSaveTimeout = null
    }
    const tabs = window.__exportTabState()
    if (tabs.length > 0) {
      api.tabsAutoSave(tabs)
      lastAutoSaveAt = Date.now()
    }
  }
  const scheduleAutoSave = () => {
    if (autoSaveTimeout) return
    autoSaveTimeout = setTimeout(() => {
      autoSaveTimeout = null
      flushAutoSave()
    }, APP_CONFIG.TAB_STATE_AUTO_SAVE_DEBOUNCE_MS)
  }

  appStore.subscribe((state, path) => {
    if (
      path === null ||
      path.startsWith('tabs.') ||
      path.startsWith('editor.') ||
      path === 'ui.gitPanelVisible'
    ) {
      scheduleAutoSave()
    }
  })

  // Periodic flush every 30s regardless of activity
  const autoSaveInterval = setInterval(() => {
    if (Date.now() - lastAutoSaveAt >= APP_CONFIG.TAB_STATE_AUTO_SAVE_INTERVAL_MS) {
      flushAutoSave()
    }
  }, APP_CONFIG.TAB_STATE_AUTO_SAVE_INTERVAL_MS)

  window.addEventListener('beforeunload', () => {
    clearInterval(autoSaveInterval)
    if (autoSaveTimeout) {
      clearTimeout(autoSaveTimeout)
      autoSaveTimeout = null
      // После согласованного выхода main уже сохранил состояние один раз.
      if (!rendererCloseLocked) flushAutoSave()
    }
  })

  /**
   * Восстанавливает состояние ИИ-агента вкладки из tabs-state.json (activeAgentId/isBusy,
   * см. tab-bar.js exportState). Применяется ТОЛЬКО для tmux-вкладок: лишь персистентная
   * сессия сохраняет живой процесс агента между запусками eTty. Для локальных и обычных
   * SSH-вкладок шелл при рестарте создаётся заново — состояние агента сбрасывается.
   * Фактическое наличие агента позже подтверждает ресинк tmux (onSshSessionState).
   */
  const applySavedAgentState = (tab, saved) => {
    const isTmux = saved?.ssh?.persistence === 'tmux'
    if (!isTmux) {
      tab.isBusy = false
      tab.activeAgentId = null
      return
    }
    tab.isBusy = !!saved.isBusy
    tab.activeAgentId = saved.activeAgentId || null
    // busy tmux-вкладки всегда оптимистичный (честного OSC 133 при re-attach не бывает) —
    // даёт право на ручной сброс крестиком в панели быстрых команд.
    tab._busyOptimistic = tab.isBusy
  }

  // Restore tabs from saved state (used by menu trigger)
  async function restoreTabs(savedTabs) {
    // Create new tabs first
    const oldCount = tabBar.tabs.length
    let activeIndex = oldCount
    let addedCount = 0
    isRestoringTabs = true
    try {
      for (let i = 0; i < savedTabs.length; i++) {
        let tabData
        try {
          const sshInfo = savedTabs[i].ssh ? { ...savedTabs[i].ssh, remoteCwd: savedTabs[i].remoteCwd || null } : null
          tabData = await createTab(api, savedTabs[i].rootPath, savedTabs[i].tabId, sshInfo)
        } catch (e) {
          console.error('[restoreTabs] Failed to restore tab', savedTabs[i].rootPath, e.message)
          continue
        }
        const tab = tabBar.addTab(tabData)
        applySavedAgentState(tab, savedTabs[i])
        tab._savedEditorState = savedTabs[i].editorState || null
        tab.gitPanelVisible = savedTabs[i].gitPanelVisible || false
        setupTabHandlers(tab)
        tab.fitAddon.fit()
        addedCount++
        if (savedTabs[i].isActive) activeIndex = oldCount + i
      }
      // Ни одной вкладки не удалось создать (например, PTY недоступен) — оставляем
      // старые вкладки нетронутыми вместо того, чтобы удалить их и остаться без ничего.
      if (addedCount === 0) return
      // Switch to restored active tab
      tabBar.switchTo(activeIndex)
      // Remove old tabs (in reverse to keep indices stable)
      for (let i = oldCount - 1; i >= 0; i--) {
        const tab = tabBar.tabs[i]
        agentMonitor.remove(tab)
        tab._sshOverlay?.destroy()
        terminalRenderer.detach(tab)
        if (tab.pid != null) api.ptyKill(tab.pid)
        tab.term.dispose()
        tab.container.remove()
        tab.element.remove()
        tabBar.tabs.splice(i, 1)
        if (tabBar.activeIndex > i) tabBar.activeIndex--
      }
      tabBar.switchTo(tabBar.activeIndex)
      await waitForEditorStable()
    } finally {
      isRestoringTabs = false
    }
    // Restore editor files for the active tab
    const activeRestored = tabBar.getActive()
    if (activeRestored?._savedEditorState) {
      await editorPanel.restoreEditorFromSaved(activeRestored._savedEditorState)
      delete activeRestored._savedEditorState
    }
    for (const tab of tabBar.tabs) {
      if (tab !== activeRestored && tab._savedEditorState) {
        tab.editorState = { ...tab._savedEditorState, _detachedTabs: null }
        delete tab._savedEditorState
      }
    }
    // Restore git panel for the active tab
    if (activeRestored?.gitPanelVisible) {
      openGitPanelForTab(activeRestored)
    }
    // Подключаем только активную восстановленную SSH-вкладку (см. isRestoringTabs выше)
    if (activeRestored?.ssh && !activeRestored._sshEverConnected) {
      connectSshTab(activeRestored)
    }
    await api.tabsDeleteSavedState()
    api.tabsStateChanged()
  }

  // Check for saved state on startup
  let restored = false
  const hasSaved = await api.tabsHasSavedState()
  if (hasSaved) {
    const savedTabs = await api.tabsLoadSavedState()
    if (savedTabs && savedTabs.length > 0) {
      const shouldRestore = await api.tabsShowRestoreDialog(savedTabs.length)
      if (shouldRestore) {
        let activeIndex = 0
        isRestoringTabs = true
        try {
          for (let i = 0; i < savedTabs.length; i++) {
            let tabData
            try {
              const sshInfo = savedTabs[i].ssh ? { ...savedTabs[i].ssh, remoteCwd: savedTabs[i].remoteCwd || null } : null
              tabData = await createTab(api, savedTabs[i].rootPath, savedTabs[i].tabId, sshInfo)
            } catch (e) {
              console.error('[Init] Failed to restore tab', savedTabs[i].rootPath, e.message)
              continue
            }
            const tab = tabBar.addTab(tabData)
            applySavedAgentState(tab, savedTabs[i])
            tab._savedEditorState = savedTabs[i].editorState || null
            tab.gitPanelVisible = savedTabs[i].gitPanelVisible || false
            setupTabHandlers(tab)
            tab.fitAddon.fit()
            if (savedTabs[i].isActive) activeIndex = i
          }
          if (savedTabs.length > 0) tabBar.switchTo(activeIndex)
          await waitForEditorStable()
        } finally {
          isRestoringTabs = false
        }
        // Restore editor files for the active tab
        const activeTab = tabBar.getActive()
        if (activeTab?._savedEditorState) {
          await editorPanel.restoreEditorFromSaved(activeTab._savedEditorState)
          delete activeTab._savedEditorState
        }
        // Stash saved editor state on inactive tabs for lazy restore on switch
        for (const tab of tabBar.tabs) {
          if (tab !== activeTab && tab._savedEditorState) {
            tab.editorState = { ...tab._savedEditorState, _detachedTabs: null }
            delete tab._savedEditorState
          }
        }
        // Restore git panel for the active tab
        if (activeTab?.gitPanelVisible) {
          openGitPanelForTab(activeTab)
        }
        // Подключаем только активную восстановленную SSH-вкладку (lazy connect для остальных)
        if (activeTab?.ssh && !activeTab._sshEverConnected) {
          connectSshTab(activeTab)
        }
        // Если все вкладки не удалось восстановить (см. catch выше), tabBar пуст —
        // считаем, что восстановление не удалось, и даём шанс запасному локальному табу ниже.
        restored = tabBar.tabs.length > 0
      }
      await api.tabsDeleteSavedState()
      api.tabsStateChanged()
    }
  }

  if (!restored) {
    let firstTabData
    try {
      firstTabData = await createTab(api, startCwd)
    } catch (e) {
      console.error('[Init] Failed to create initial tab', startCwd, e.message)
    }
    if (firstTabData) {
      const firstTab = tabBar.addTab(firstTabData)
      firstTab.isBusy = false
      firstTab.activeAgentId = null
      setupTabHandlers(firstTab)
      firstTab.fitAddon.fit()
    }
  }

  syncStatusBarTerminalState()

  // Cleanup orphaned history files
  const activeTabIds = tabBar.tabs.map(t => t.tabId).filter(Boolean)
  api.historyCleanup(activeTabIds)

  // Menu: restore tabs trigger
  api.onTabsTriggerRestore(async () => {
    const savedTabs = await api.tabsLoadSavedState()
    if (savedTabs && savedTabs.length > 0) {
      await restoreTabs(savedTabs)
    }
  })

  // Fullscreen: убираем padding titlebar
  api.onFullscreenChange((isFullscreen) => {
    document.body.classList.toggle('fullscreen', isFullscreen)
  })

  // Индикатор фокуса: подсвечиваем активную панель, снимаем при потере фокуса
  const editorPanelEl = document.getElementById('editor-panel')
  const updateFocusIndicator = (target) => {
    const inTerminal = !!target.closest('#terminal-container')
    const inEditor = !!target.closest('#editor-panel')
    terminalContainerEl.classList.toggle('panel-focused', inTerminal)
    editorPanelEl.classList.toggle('panel-focused', inEditor)
  }
  function onFocusIn(e) { updateFocusIndicator(e.target) }
  function onMouseDown(e) { updateFocusIndicator(e.target) }
  function onWindowBlur() {
    terminalContainerEl.classList.remove('panel-focused')
    editorPanelEl.classList.remove('panel-focused')
  }
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('mousedown', onMouseDown)
  window.addEventListener('blur', onWindowBlur)

  // Кнопки навигации сайдбара
  btnUp.disabled = startCwd === '/'
  btnUp.addEventListener('click', () => shellCmdToPtyActive(c => c.up()))
  btnHome.addEventListener('click', () => shellCmdToPtyActive(c => c.home()))

  const activityRail = new ActivityRail({
    railEl: document.getElementById('activity-rail'),
    eventBus: bus,
    store: appStore,
    isMac: IS_MAC,
    isBlocked: () => settingsPage.isVisible() || gitPanel.isVisible()
  })

  const sessionsRailButton = document.getElementById('btn-rail-sessions')
  const showSessions = () => {
    if (!settingsPage.isVisible() && !gitPanel.isVisible() && !hasOpenModal()) bus.emit('sessions.open')
  }
  const getSessionRows = (discovered = new Map()) => buildSessionRows({
      tabs: tabBar.tabs, active: tabBar.getActive(), connections: sshPanel.getConnections(), discovered,
      agentLabels: Object.fromEntries([...SUPPORTED_AGENTS, ...(config.agents?.custom || [])].map(a => [a.id, a.label || a.id])),
      observed: agentMonitor.snapshot(),
      gitSummary: (()=>{const tab=tabBar.getActive(); return tab?.pid != null ? gitStatusService.summaryFor(tab.rootPath,tab.ssh?{kind:'ssh',sessionId:tab.pid}:null) : null})(),
    })
  const sessionsDialog = new SessionsDialog({
    api, eventBus: bus, getConnections: () => sshPanel.getConnections(), getRows:getSessionRows,
    refreshAgents:()=>agentMonitor.refresh(tabBar.tabs), getHistory:()=>agentMonitor.history,
    beginRemoteRefresh: connection => agentMonitor.beginRemoteRefresh(connection),
    applyRemoteRefresh: (request, connection, sessions) => agentMonitor.applyRemoteRefresh(request, connection, sessions),
    clearHistory:()=>agentMonitor.clearHistory(),
  })
  const offAgentLabels = bus.on('agents.observed', snapshot => {
    for (const tab of tabBar.tabs) {
      const value = snapshot[tab.tabId]
      let label = ''
      if (value?.agentId && !value.stale) {
        label = value.agentId + ' · ' + PHASE_LABELS[value.phase]
        if (value.phaseSource === 'osc7501') label += ' · OSC 7501'
        if (value.source === 'osc7501' || value.confidence === 'medium') label += ' · со слов CLI'
      }
      const badge = tab.element.querySelector('.tab-agent-observation')
      if (!label) { badge?.remove(); continue }
      const node = badge || document.createElement('span')
      node.className = 'tab-agent-observation'
      node.textContent = 'AI'
      node.title = label
      node.setAttribute('aria-label',label)
      if (!badge) tab.element.insertBefore(node,tab.element.querySelector('.tab-close'))
    }
    const count = Object.values(snapshot).filter(needsAttention).length
    sessionsRailButton.dataset.attention = count ? String(count) : ''
  })
  const refreshAgentFocus = () => { agentMonitor.publish();agentMonitor.request(tabBar.getActive()) }
  window.addEventListener('focus', refreshAgentFocus)
  const nextWaitingAgent = () => {
    if (rendererCloseLocked || tabBar.disabled || hasOpenModal()) return
    const next = nextAttention(getSessionRows(), tabBar.getActive()?.tabId)
    if (!next) { showToast('Нет подтверждённых ожидающих агентов'); return }
    const owner = tabBar.tabs.find(t=>t.tabId===next.tabId && t.pid!=null && !t._sshConnecting)
    if (!owner || !needsAttention(agentMonitor.snapshot()[owner.tabId])) return
    bus.emit('sessions.resume',next)
  }
  sessionsRailButton.addEventListener('click', showSessions)
  const unsubscribeSessionResume = bus.on('sessions.resume', row => {
    resumeSessionRow(row, {
      tabs: tabBar.tabs,
      switchTo: (index) => tabBar.switchTo(index),
      connectSshTab: (tab) => { connectSshTab(tab) },
      connectSsh: (payload) => bus.emit('ssh.connect', payload),
      focusTerminal: (tab) => { tab?.term?.focus?.() },
      notify: (message) => showToast(message, 'error'),
      refreshList: () => bus.emit('sessions.refresh'),
    })
  })

  // — Командная палитра: реестр команд приложения —
  const commandRegistry = new CommandRegistry()
  const candidateContext=owner=>owner.ssh?{kind:'ssh',sessionId:owner.pid}:{kind:'local'}
  const resourceMatches=(a,b)=>a&&b&&JSON.stringify(a)===JSON.stringify(b)
  async function draftCandidates(entry){
    const found=[]
    for(const owner of tabBar.tabs){
      if(!owner.pid||Boolean(owner.ssh)!==(entry.resource.kind==='ssh')||(owner.ssh&&owner._sshFsAvailable!==true))continue
      const result=await api.draftContext({kind:entry.resource.kind,pid:owner.pid,path:entry.resource.path})
      if(result.ok&&resourceMatches(result.resource,entry.resource))found.push(owner)
    }
    return found
  }
  async function prepareDraft(entry,choice=null){
    const fail=(error)=>({ok:false,error})
    if(drafts.has(entry.id))return fail('Этот черновик уже связан с открытым редактором.')
    const candidates=await draftCandidates(entry)
    if(!candidates.length)return fail('Оригинал недоступен. Откройте подходящий терминал или подключитесь самостоятельно. Текст черновика остаётся доступен.')
    if(choice===null&&candidates.length>1)return {ok:true,choices:candidates.map(t=>({id:t.tabId,label:t.folderName||t.ssh?.label||'Терминал'}))}
    const owner=choice===null?candidates[0]:candidates.find(t=>t.tabId===choice)
    if(!owner)return fail('Вкладка изменилась. Повторите сравнение.')
    const path=entry.resource.path,pid=owner.pid,ctx=candidateContext(owner)
    const map=owner===editorPanel.getOwner()?editorPanel.getLiveTabs():owner.editorState?._detachedTabs
    const tab=map?.get(path),doc=tab?.view?.state?.doc
    const dirty=!!(tab?.modified||tab?.baseUncertain||tab&&editorPanel._saveController.isSaving(tab))
    const ret=await Promise.all([api.fsReadFile(path,ctx),api.fsStatFile(path,ctx)])
    if(!ret[0]?.success||!ret[1]?.success||owner.pid!==pid||!tabBar.tabs.includes(owner))return fail('Не удалось прочитать оригинал. Черновик сохранён.')
    const original=ret[0].content
    const text=dirty?doc.toString():original
    const digest=await draftDigest(original)
    return {ok:true,owner,pid,tab,doc,dirty,path,original,text,mtime:ret[1].mtimeMs,digest,matches:!dirty&&digest===await draftDigest(entry.text),sameBase:!dirty&&entry.baseDigest===digest}
  }
  async function applyDraft(entry,view,isCurrent=()=>true){
    const failure={ok:false,error:'Контекст или файл изменился. Повторите сравнение.'}
    if(!isCurrent())return failure
    if(settingsPage.isVisible())settingsPage.hide()
    const fresh=await prepareDraft(entry,view.owner.tabId)
    if(!isCurrent()||!fresh.ok||fresh.dirty||fresh.matches||fresh.digest!==view.digest||fresh.owner!==view.owner||fresh.pid!==view.pid||fresh.tab!==view.tab||fresh.doc!==view.doc)return failure
    const owner=fresh.owner
    if(tabBar.getActive()!==owner)tabBar.switchTo(tabBar.tabs.indexOf(owner))
    if(!await waitForEditorStable()||!isCurrent()||tabBar.getActive()!==owner||owner.pid!==fresh.pid||editorPanel.getOwner()!==owner)return failure
    await editorPanel.openFile(entry.resource.path)
    if(!isCurrent()||tabBar.getActive()!==owner||owner.pid!==fresh.pid||editorPanel.getOwner()!==owner)return failure
    const tab=editorPanel.getLiveTabs().get(entry.resource.path)
    if(!tab||tab.modified||tab.baseUncertain||editorPanel._saveController.isSaving(tab))return failure
    const doc=tab.view.state.doc
    const current=await prepareDraft(entry,owner.tabId)
    if(!isCurrent()||!current.ok||current.dirty||current.digest!==fresh.digest||current.tab!==tab||current.doc!==doc||tab.view.state.doc!==doc)return failure
    const latest=await api.draftOpen({id:entry.id,revision:entry.revision})
    if(!isCurrent()||!latest.ok||latest.entry.text!==entry.text||tab.view.state.doc!==doc||!editorPanel._isDocumentOwned(owner,entry.resource.path,tab))return failure
    const adopted=await drafts.adopt(owner,entry.resource.path,tab,entry)
    if(!adopted)return failure
    if(!isCurrent()||tab.view.state.doc!==doc||owner.pid!==fresh.pid||!editorPanel._isDocumentOwned(owner,entry.resource.path,tab)){drafts.cancelAdopt(tab,entry);return failure}
    editorPanel.applyRecoveredText(tab,current.original,current.mtime,entry.text)
    drafts.adopted(tab)
    if(!drafts.consent[entry.resource.kind])showToast('Защита выключена: новые изменения не будут копироваться','info')
    return {ok:true}
  }
  const draftDialog=new DraftDialog({api,drafts,prepare:prepareDraft,apply:applyDraft})
  bus.on('drafts.show',()=>void draftDialog.open())
  void draftDialog.poll()
  const overlayOpen = () => settingsPage.isVisible() || gitPanel.isVisible()
  const toggleStore = (key) => () => appStore.set(key, !appStore.get(key))
  const registerCommands = (commands) => commands.forEach(c => commandRegistry.register(c))

  registerCommands([
    { id:'view.drafts',group:'Вкладки',title:'Восстановить черновики',keywords:['черновик','восстановление'],run:()=>void draftDialog.open() },
    { id: 'view.agent-next', group: 'Вкладки', title: 'К следующему ожидающему агенту', keywords: ['AI','агент','внимание'], when: () => !overlayOpen() && !hasOpenModal(), run: nextWaitingAgent },
    { id: 'view.sessions', group: 'Вкладки', title: 'Мои сессии', keywords: ['tmux', 'SSH', 'проекты', 'агенты'], when: () => !overlayOpen(), run: showSessions },
    { id: 'view.toggle-sidebar', group: 'Вид', title: 'Показать/скрыть файлы', keywords: ['дерево', 'боковая панель'], when: () => !overlayOpen(), run: toggleStore('ui.sidebarVisible') },
    { id: 'view.toggle-editor', group: 'Вид', title: 'Показать/скрыть редактор', hotkey: HOTKEYS.toggleEditor, when: () => !overlayOpen(), run: toggleStore('ui.editorVisible') },
    { id: 'view.toggle-ssh', group: 'Вид', title: 'Показать/скрыть SSH-подключения', when: () => !overlayOpen() && sshPanelPosition !== 'off', run: toggleStore('ui.sshPanelVisible') },
    { id: 'view.toggle-git', group: 'Вид', title: 'Открыть/закрыть Git', hotkey: HOTKEYS.toggleGit, run: toggleStore('ui.gitPanelVisible') },
    { id: 'view.search', group: 'Вид', title: 'Поиск по проекту', hotkey: HOTKEYS.searchProject, keywords: ['найти', 'grep'], when: () => !overlayOpen(), run: () => bus.emit('search.show') },
    { id: 'app.settings', group: 'Приложение', title: 'Открыть настройки', hotkey: HOTKEYS.openSettings, run: () => btnSettings.click() },
    { id: 'tab.new-local', group: 'Вкладки', title: 'Новая локальная вкладка', hotkey: HOTKEYS.newTab, when: () => !settingsPage.isVisible(), run: () => bus.emit('tab.add', { local: true }) },
    {
      id: 'tab.new-ssh', group: 'Вкладки', title: 'Новая вкладка SSH…', keywords: ['подключение', 'сервер'],
      when: () => !settingsPage.isVisible() && sshPanel.getConnections().length > 0,
      run: () => bus.emit('tab.add.menu', { x: window.innerWidth / 2 - 90, y: window.innerHeight / 3 })
    },
    { id: 'tab.next', group: 'Вкладки', title: 'Следующая вкладка', when: () => tabBar.tabs.length > 1 && !tabBar.disabled, run: () => tabBar.switchRelative(1) },
    { id: 'tab.prev', group: 'Вкладки', title: 'Предыдущая вкладка', when: () => tabBar.tabs.length > 1 && !tabBar.disabled, run: () => tabBar.switchRelative(-1) },
    {
      id: 'tab.close', group: 'Вкладки', title: 'Закрыть вкладку', when: () => !tabBar.disabled && !!tabBar.getActive(),
      run: () => bus.emit('tab.close.request', { tabs: [tabBar.getActive()] })
    },
    {
      id: 'terminal.recover-renderer',
      group: 'Терминал',
      title: 'Восстановить рендерер терминала',
      keywords: ['артефакты', 'глитч', 'webgl', 'текстуры', 'очистить', 'восстановление'],
      when: () => !tabBar.disabled && !!tabBar.getActive(),
      run: () => {
        const activeTab = tabBar.getActive()
        if (activeTab) terminalRenderer.recover(activeTab)
      }
    },
    {
      id: 'theme.auto', group: 'Оформление', title: 'Тема: как в системе', keywords: ['светлая', 'тёмная', 'авто'],
      run: () => settingsPage.setAppearance('themeMode', 'auto')
    },
    ...Object.entries(loadedThemes).map(([id, theme]) => ({
      id: `theme.set.${id}`, group: 'Оформление', title: `Тема: ${theme.name}`,
      run: () => {
        settingsPage.setAppearance('theme', id)
        settingsPage.setAppearance('themeMode', 'manual')
      }
    }))
  ])

  const commandPalette = new CommandPalette({ registry: commandRegistry, isMac: IS_MAC })
  settingsPage.setCommandRegistry(commandRegistry, IS_MAC)

  btnToggleSidebar.classList.add('active')
  btnToggleSidebar.addEventListener('click', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    appStore.set('ui.sidebarVisible', !appStore.get('ui.sidebarVisible'))
  })

  btnToggleEditor.addEventListener('click', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    appStore.set('ui.editorVisible', !appStore.get('ui.editorVisible'))
  })

  btnToggleSsh.addEventListener('click', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    appStore.set('ui.sshPanelVisible', !appStore.get('ui.sshPanelVisible'))
  })

  // Горячая клавиша Cmd+E / Ctrl+E — toggle панели редактора
  // Cmd+F / Ctrl+F — открыть поиск по проекту
  function onKeyDown(e) {
    // Командная палитра: Cmd/Ctrl+K и Cmd/Ctrl+Shift+P — из любого места, в том числе из терминала
    if (matchesHotkey(e, HOTKEYS.commandPalette, IS_MAC) || matchesHotkey(e, HOTKEYS.commandPaletteAlt, IS_MAC)) {
      e.preventDefault()
      commandPalette.toggle()
      return
    }
    // Cmd/Ctrl+, — настройки
    if (matchesHotkey(e, HOTKEYS.openSettings, IS_MAC) && !commandPalette.isVisible()) {
      e.preventDefault()
      btnSettings.click()
      return
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'e' && !e.shiftKey && !e.altKey) {
      // Не перехватываем, если фокус в CodeMirror (он сам обработает)
      if (document.activeElement?.closest('#editor-body')) return
      if (settingsPage.isVisible() || gitPanel.isVisible()) return
      e.preventDefault()
      appStore.set('ui.editorVisible', !appStore.get('ui.editorVisible'))
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'f' && !e.shiftKey && !e.altKey) {
      // Не перехватываем, если фокус в CodeMirror (у CodeMirror свой поиск)
      if (document.activeElement?.closest('#editor-body')) return
      if (settingsPage.isVisible() || gitPanel.isVisible()) return
      e.preventDefault()
      bus.emit('search.show')
    }
    // Cmd+Shift+T / Ctrl+Shift+T — новая локальная вкладка (даже если активна SSH-вкладка)
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
      if (document.activeElement?.closest('#editor-body')) return
      if (settingsPage.isVisible()) return
      e.preventDefault()
      bus.emit('tab.add', { local: true })
    }
    // Cmd+Shift+G / Ctrl+Shift+G — toggle git-панели (открыть/закрыть)
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'g') {
      if (document.activeElement?.closest('#editor-body')) return
      if (settingsPage.isVisible()) return
      e.preventDefault()
      appStore.set('ui.gitPanelVisible', !appStore.get('ui.gitPanelVisible'))
    }
    if (tabSwitchHotkey !== 'none' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const modMatch =
        (tabSwitchHotkey === 'cmd-option' && e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey) ||
        (tabSwitchHotkey === 'cmd-shift' && e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey)
      if (modMatch) {
        // Не перехватываем в редакторе — там стрелки с модификатором двигают курсор
        if (document.activeElement?.closest('#editor-body')) return
        if (settingsPage.isVisible() || gitPanel.isVisible()) return
        e.preventDefault()
        tabBar.switchRelative(e.key === 'ArrowRight' ? 1 : -1)
      }
    }
  }
  document.addEventListener('keydown', onKeyDown)

  // Двойное нажатие Shift — открыть поиск по проекту
  let lastShiftTime = 0
  function onShiftKeyDown(e) {
    if (e.key === 'Shift' && !e.repeat) {
      const now = Date.now()
      if (now - lastShiftTime < APP_CONFIG.SEARCH_DOUBLE_SHIFT_TIMEOUT_MS) {
        if (settingsPage.isVisible() || gitPanel.isVisible() || projectSearch.isVisible()) return
        e.preventDefault()
        bus.emit('search.show')
        lastShiftTime = 0
      } else {
        lastShiftTime = now
      }
    }
  }
  document.addEventListener('keydown', onShiftKeyDown)

  btnRefreshTree.innerHTML = Icons.refresh

  btnRefreshTree.addEventListener('click', async () => {
    btnRefreshTree.classList.add('spinning')
    const startTime = Date.now()
    try {
      await fileTree.refresh()
    } finally {
      const elapsed = Date.now() - startTime
      const minSpin = 1200
      const remaining = Math.max(0, minSpin - elapsed)
      setTimeout(() => {
        btnRefreshTree.classList.remove('spinning')
      }, remaining)
    }
  })

  btnToggleHidden.innerHTML = Icons.eyeOff

  let showHidden = false
  btnToggleHidden.addEventListener('click', () => {
    showHidden = !showHidden
    btnToggleHidden.innerHTML = showHidden ? Icons.eye : Icons.eyeOff
    btnToggleHidden.classList.toggle('active', showHidden)
    btnToggleHidden.title = showHidden ? 'Скрыть скрытые файлы' : 'Показать скрытые файлы'
    fileTree.setShowHidden(showHidden)
  })

  btnSearchProject.innerHTML = Icons.search
  btnSearchProject.addEventListener('click', () => {
    if (settingsPage.isVisible() || gitPanel.isVisible()) return
    bus.emit('search.show')
  })

  // Кастомный drag тайтлбара — работает даже когда вкладки заполняют всю ширину
  const titlebarEl = document.getElementById('titlebar')
  let dragState = null
  let dragRequest = null
  let titlebarDidDrag = false

  titlebarEl.addEventListener('mousedown', async (e) => {
    if (e.button !== 0) return
    onMouseUp()
    titlebarDidDrag = false
    const request = {}
    dragRequest = request
    const startScreenX = e.screenX
    const startScreenY = e.screenY
    try {
      const bounds = await api.windowGetBounds()
      // A delayed IPC reply must not revive an ended or superseded gesture.
      if (dragRequest !== request) return
      dragState = {
        startScreenX,
        startScreenY,
        startWinX: bounds.x,
        startWinY: bounds.y,
        winWidth: bounds.width,
        winHeight: bounds.height
      }
    } catch {
      if (dragRequest === request) onMouseUp()
    }
  })

  function onMouseMove(e) {
    // Mouseup can be delivered outside our window; the button mask also
    // invalidates the pending request when we next receive mouse movement.
    if (!(e.buttons & 1)) { onMouseUp(); return }
    if (!dragState) return
    const dx = e.screenX - dragState.startScreenX
    const dy = e.screenY - dragState.startScreenY
    if (!titlebarDidDrag && (Math.abs(dx) > APP_CONFIG.TITLEBAR_DRAG_THRESHOLD_PX || Math.abs(dy) > APP_CONFIG.TITLEBAR_DRAG_THRESHOLD_PX)) {
      titlebarDidDrag = true
    }
    if (titlebarDidDrag) {
      api.windowMove(dragState.startWinX + dx, dragState.startWinY + dy, dragState.winWidth, dragState.winHeight)
    }
  }

  function onMouseUp() {
    dragRequest = null
    dragState = null
  }

  document.addEventListener('mousemove', onMouseMove)
  document.addEventListener('mouseup', onMouseUp)
  window.addEventListener('blur', onMouseUp)

  // Отменяем click по тайтлбару если был drag, но не блокируем клики по вкладкам и кнопкам tab-bar
  titlebarEl.addEventListener('click', (e) => {
    if (titlebarDidDrag) {
      if (!e.target.closest('#tab-bar')) {
        e.stopImmediatePropagation()
      }
      titlebarDidDrag = false
    }
  }, true)

  // Ширины панелей из прошлого запуска (в пределах допустимых)
  {
    const saved = loadPanelWidths()
    const apply = (el, name, min, max) => {
      const width = clampWidth(saved[name], min, max)
      if (el && width !== null) el.style.width = `${width}px`
    }
    apply(sidebar, 'sidebar', APP_CONFIG.SIDEBAR_MIN_WIDTH, APP_CONFIG.SIDEBAR_MAX_WIDTH)
    apply(editorPanel._panelEl, 'editor', APP_CONFIG.EDITOR_MIN_WIDTH, window.innerWidth * APP_CONFIG.EDITOR_MAX_WIDTH_RATIO)
    apply(sshPanel._panelEl, 'ssh', APP_CONFIG.SSH_PANEL_MIN_WIDTH, APP_CONFIG.SSH_PANEL_MAX_WIDTH)
  }

  // Resize handle — изменение ширины сайдбара
  resizeHandle.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizeHandle.classList.add('dragging')
    const startX = e.clientX
    const startWidth = sidebar.offsetWidth
    const onMove = (e) => {
      const newWidth = Math.max(
        APP_CONFIG.SIDEBAR_MIN_WIDTH,
        Math.min(APP_CONFIG.SIDEBAR_MAX_WIDTH, startWidth + e.clientX - startX)
      )
      sidebar.style.width = newWidth + 'px'
      tabBar.getActive()?.fitAddon.fit()
    }
    const onUp = () => {
      resizeHandle.classList.remove('dragging')
      savePanelWidth('sidebar', sidebar.offsetWidth)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })

  // Resize handle для правой панели редактора
  const resizeHandleRight = document.getElementById('resize-handle-right')
  resizeHandleRight.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizeHandleRight.classList.add('dragging')
    const startX = e.clientX
    const startWidth = editorPanel._panelEl.offsetWidth
    const onMove = (e) => {
      // Перетаскиваем влево — редактор расширяется
      const newWidth = Math.max(
        APP_CONFIG.EDITOR_MIN_WIDTH,
        Math.min(window.innerWidth * APP_CONFIG.EDITOR_MAX_WIDTH_RATIO, startWidth - (e.clientX - startX))
      )
      editorPanel._panelEl.style.width = newWidth + 'px'
      tabBar.getActive()?.fitAddon.fit()
    }
    const onUp = () => {
      resizeHandleRight.classList.remove('dragging')
      savePanelWidth('editor', editorPanel._panelEl.offsetWidth)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })

  // Resize handle для панели SSH — направление зависит от текущей позиции (left/right)
  resizeHandleSsh.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizeHandleSsh.classList.add('dragging')
    const startX = e.clientX
    const startWidth = sshPanel._panelEl.offsetWidth
    const isLeft = sshPanelPosition === 'left'
    const onMove = (e) => {
      const delta = isLeft ? (e.clientX - startX) : -(e.clientX - startX)
      const newWidth = Math.max(
        APP_CONFIG.SSH_PANEL_MIN_WIDTH,
        Math.min(APP_CONFIG.SSH_PANEL_MAX_WIDTH, startWidth + delta)
      )
      sshPanel._panelEl.style.width = newWidth + 'px'
      tabBar.getActive()?.fitAddon.fit()
    }
    const onUp = () => {
      resizeHandleSsh.classList.remove('dragging')
      savePanelWidth('ssh', sshPanel._panelEl.offsetWidth)
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  })

  // ResizeObserver — подгонка активного терминала при изменении размера
  // Debounced: fitAddon.resize → pty:resize цепочка не должна молотить при
  // анимациях или быстрых resize-событиях (sidebar drag, fullscreen toggle).
  function debounce(fn, ms) {
    return (...args) => {
      clearTimeout(resizeDebounceTimer)
      resizeDebounceTimer = setTimeout(() => fn(...args), ms)
    }
  }
  resizeObserver = new ResizeObserver(debounce(() => tabBar.getActive()?.fitAddon.fit(), APP_CONFIG.RESIZE_OBSERVER_DEBOUNCE_MS))
  resizeObserver.observe(terminalContainerEl)

  // Cleanup function: disconnect observer, clear timer, remove global listeners, destroy container
  function cleanupRenderer() {
    for (const tab of tabBar.tabs) tab._textPaste?.detach()
    unwatchSystemScheme()
    activityRail.destroy()
    sessionsRailButton.removeEventListener('click', showSessions)
    unsubscribeSessionResume()
    draftDialog.destroy()
    sessionsDialog.destroy()
    offAgentLabels()
    window.removeEventListener('focus',refreshAgentFocus)
    agentMonitor.destroy()
    commandPalette.destroy()
    clearTimeout(resizeDebounceTimer)
    resizeDebounceTimer = null
    if (resizeObserver) {
      resizeObserver.disconnect()
      resizeObserver = null
    }
    document.removeEventListener('focusin', onFocusIn)
    document.removeEventListener('mousedown', onMouseDown)
    window.removeEventListener('blur', onWindowBlur)
    document.removeEventListener('keydown', onKeyDown)
    document.removeEventListener('keydown', onShiftKeyDown)
    document.removeEventListener('mousemove', onMouseMove)
    document.removeEventListener('mouseup', onMouseUp)
    window.removeEventListener('blur', onMouseUp)
    onMouseUp()
    gitStatusService.destroy()
    projectSearch.destroy()
    addTabMenu.destroy()
    container.destroy()
  }

  window.addEventListener('beforeunload', cleanupRenderer)

  // Performance diagnostics — disabled by default, enable via window.__diagnostics.start()
  // (querySelectorAll('*') every 3s can cause style recalculation and UI stutter)
  window.__diagnostics = diagnostics
}

init()
