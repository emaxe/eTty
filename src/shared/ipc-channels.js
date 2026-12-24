/**
 * IPC channel names — shared between main and renderer processes.
 * Single source of truth for all inter-process communication.
 */

export const IPC_CHANNELS = Object.freeze({
  // Draft recovery
  DRAFT_STATUS: 'draft:status',
  DRAFT_CONSENT: 'draft:consent',
  DRAFT_BIND: 'draft:bind',
  DRAFT_CONTEXT: 'draft:context',
  DRAFT_CLAIM: 'draft:claim',
  DRAFT_RELEASE: 'draft:release',
  DRAFT_PUT: 'draft:put',
  DRAFT_LIST: 'draft:list',
  DRAFT_OPEN: 'draft:open',
  DRAFT_REMOVE: 'draft:remove',
  DRAFT_WARNING: 'draft:warning',
  DRAFT_STAGE_CLOSE: 'draft:stage-close',

  // PTY
  PTY_CREATE: 'pty:create',
  PTY_WRITE: 'pty:write',
  PTY_RESIZE: 'pty:resize',
  PTY_KILL: 'pty:kill',
  PTY_AGENT_PROCESSES: 'pty:agent-processes',
  PTY_DATA: 'pty:data',
  PTY_EXIT: 'pty:exit',

  // File system
  FS_READ_DIR: 'fs:read-dir',
  FS_CREATE_FILE: 'fs:create-file',
  FS_CREATE_DIR: 'fs:create-dir',
  FS_RENAME: 'fs:rename',
  FS_DELETE: 'fs:delete',
  FS_DELETE_MANY: 'fs:delete-many',
  FS_COPY: 'fs:copy',
  FS_COPY_MANY: 'fs:copy-many',
  FS_MOVE: 'fs:move',
  FS_READ_FILE: 'fs:read-file',
  FS_WRITE_FILE: 'fs:write-file',
  FS_STAT_FILE: 'fs:stat-file',
  FS_GET_CWD: 'fs:get-cwd',
  FS_SET_ROOT: 'fs:set-root',
  FS_WATCH_DIR: 'fs:watch-dir',
  FS_UNWATCH_DIR: 'fs:unwatch-dir',
  FS_DIR_CHANGED: 'fs:dir-changed',

  // Trackpad gestures (macOS native multitouch)
  TRACKPAD_SET_ENABLED: 'trackpad:set-enabled',
  TRACKPAD_GESTURE: 'trackpad:gesture',
  TRACKPAD_TOUCH: 'trackpad:touch',

  // Window
  WINDOW_GET_POSITION: 'window:get-position',
  WINDOW_GET_BOUNDS: 'window:get-bounds',
  WINDOW_MOVE: 'window:move',
  WINDOW_FULLSCREEN_CHANGE: 'window:fullscreen-change',
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_IS_MAXIMIZED: 'window:is-maximized',
  WINDOW_MAXIMIZED_CHANGE: 'window:maximized-change',

  // Tabs / state
  TABS_EXPORT_STATE: 'tabs:export-state',
  TABS_HAS_SAVED_STATE: 'tabs:has-saved-state',
  TABS_LOAD_SAVED_STATE: 'tabs:load-saved-state',
  TABS_DELETE_SAVED_STATE: 'tabs:delete-saved-state',
  TABS_SHOW_RESTORE_DIALOG: 'tabs:show-restore-dialog',
  TABS_STATE_CHANGED: 'tabs:state-changed',
  TABS_TRIGGER_RESTORE: 'tabs:trigger-restore',
  TABS_AUTO_SAVE: 'tabs:auto-save',

  // History
  HISTORY_CLEANUP: 'history:cleanup',

  // Settings
  SETTINGS_LOAD: 'settings:load',
  SETTINGS_SAVE: 'settings:save',

  // Полная резервная копия настроек (*.ettybackup): config.json + пользовательские темы,
  // опционально SSH-подключения (тогда файл шифруется парольной фразой, см. settings-backup.js)
  SETTINGS_BACKUP_EXPORT: 'settings:backup-export',
  SETTINGS_BACKUP_PICK_IMPORT: 'settings:backup-pick-import',
  SETTINGS_BACKUP_IMPORT: 'settings:backup-import',
  SETTINGS_BACKUP_PREVIEW: 'settings:backup-preview',
  SETTINGS_BACKUP_UNDO_INFO: 'settings:backup-undo-info',
  SETTINGS_BACKUP_UNDO: 'settings:backup-undo',

  // Agents
  AGENTS_GET_STATUS: 'agents:get-status',
  AGENTS_REFRESH: 'agents:refresh',
  AGENTS_SETTINGS_UPDATED: 'agents:settings-updated',

  // Git
  GIT_GET_ROOT: 'git:get-root',
  GIT_GET_STATUS: 'git:get-status',
  GIT_GET_DIFF: 'git:get-diff',
  GIT_GET_BRANCHES: 'git:get-branches',
  GIT_CHECKOUT: 'git:checkout',
  GIT_CREATE_BRANCH: 'git:create-branch',
  GIT_DELETE_BRANCH: 'git:delete-branch',
  GIT_COMMIT: 'git:commit',
  GIT_PUSH: 'git:push',
  GIT_DISCARD: 'git:discard',
  GIT_STAGE: 'git:stage',
  GIT_UNSTAGE: 'git:unstage',
  GIT_DISCARD_FILE: 'git:discard-file',

  // App
  APP_HOMEDIR: 'app:homedir',
  APP_OPEN_EXTERNAL: 'app:open-external',
  APP_OPEN_URL: 'app:open-url',
  APP_RELAUNCH: 'app:relaunch',

  // Search
  SEARCH_QUERY: 'search:query',
  SEARCH_CANCEL: 'search:cancel',

  // Clipboard
  CLIPBOARD_UPLOAD_IMAGE: 'clipboard:upload-image',

  // Node version management
  NODE_VERSION_RESOLVE: 'node-version:resolve',
  NODE_VERSION_LIST_INSTALLED: 'node-version:list-installed',
  NODE_VERSION_LIST_REMOTE: 'node-version:list-remote',
  NODE_VERSION_INSTALL: 'node-version:install',
  NODE_VERSION_UNINSTALL: 'node-version:uninstall',
  NODE_VERSION_DETECT_MANAGER: 'node-version:detect-manager',
  NODE_VERSION_INSTALL_MANAGER: 'node-version:install-manager',

  // SSH connections
  SSH_LIST: 'ssh:list',
  SSH_SAVE: 'ssh:save',
  SSH_DELETE: 'ssh:delete',
  SSH_REORDER: 'ssh:reorder',

  // Перенос профилей (задача #31, *.ettyx — REQ-22/23 в docs/plans/mob/plan.md).
  // Диалог сохранения/открытия файла и парольная фраза — на стороне main (ssh-store.js/
  // ettyx-format.js), renderer только собирает флаги (includePrivateKeys) и показывает результат.
  SSH_EXPORT_CONNECTIONS: 'ssh:export-connections',
  SSH_IMPORT_PICK_FILE: 'ssh:import-pick-file',
  SSH_IMPORT_CONNECTIONS: 'ssh:import-connections',

  // SSH remote FS — готовность ControlMaster-канала для конкретного pid (Этап 3/4)
  SSH_FS_READY: 'ssh:fs-ready',
  SSH_FS_RETRY: 'ssh:fs-retry',

  // Персистентные удалённые сессии (tmux) — ресинк cwd/busy после attach, когда OSC 7/133
  // не проходят наружу сами (см. remote-shell-hooks.js, Этап 2)
  SSH_SESSION_STATE: 'ssh:session-state',
  // Повторный запрос ресинка (renderer → main): ответ приходит тем же событием SSH_SESSION_STATE
  SSH_SESSION_RESYNC: 'ssh:session-resync',

  // Постоянные сессии запрошены (persistence:'tmux'), но tmux на сервере не найден — push с
  // готовой командой установки (см. ssh/tmux-install.js), если менеджер пакетов распознан
  SSH_TMUX_MISSING: 'ssh:tmux-missing',

  // Панель tmux-сессий — служебный ControlMaster НА ПОДКЛЮЧЕНИЕ (не на PTY), см.
  // ssh/ssh-connection-master.js. acquire/release — держат мастер живым, пока строка
  // подключения раскрыта в панели.
  SSH_MASTER_ACQUIRE: 'ssh:master-acquire',
  SSH_MASTER_RELEASE: 'ssh:master-release',
  SSH_SESSIONS_LIST: 'ssh:sessions-list',
  SSH_SESSION_KILL: 'ssh:session-kill',
  SSH_SESSION_RENAME: 'ssh:session-rename',
})
