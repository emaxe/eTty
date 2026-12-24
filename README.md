# eTty

[🇷🇺 Русский](README.ru.md)

<p align="center">
  <a href="https://github.com/emaxe/eTty/releases/latest"><img src="https://img.shields.io/github/v/release/emaxe/eTty?label=release" alt="Latest release" /></a>
  <a href="https://github.com/emaxe/eTty/releases"><img src="https://img.shields.io/github/downloads/emaxe/eTty/total" alt="Downloads" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey" alt="Platforms: macOS, Windows, Linux" />
  <img src="https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white" alt="Electron 45" />
  <img src="https://img.shields.io/badge/mobile-Android%20%7C%20iOS%20%7C%20Flutter-02569A?logo=flutter&logoColor=white" alt="Mobile app: Flutter, Dart (Android, iOS)" />
  <a href="https://github.com/emaxe/eTty/commits"><img src="https://img.shields.io/github/last-commit/emaxe/eTty" alt="Last commit" /></a>
  <a href="https://github.com/emaxe/eTty/actions/workflows/mobile.yml"><img src="https://github.com/emaxe/eTty/actions/workflows/mobile.yml/badge.svg" alt="Mobile CI" /></a>
  <a href="https://github.com/emaxe/eTty/actions/workflows/release.yml"><img src="https://github.com/emaxe/eTty/actions/workflows/release.yml/badge.svg" alt="Release build" /></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/changelog-0.9.7-blue" alt="Changelog" /></a>
</p>

Modern terminal emulator built with Electron — file tree, code editor, Git integration and AI agents. Lightweight, fast, and feature-rich.

<p align="center">
  <img src="build/icon.png" width="128" alt="eTty icon" />
</p>

## Features

### Terminal

- **Multiple tabs** with independent shell sessions (zsh on macOS/Linux; PowerShell 7 / Windows PowerShell 5.1 / Git Bash / `cmd.exe` on Windows, selectable in Settings → Terminal)
- **Configurable terminal renderer** — Canvas 2D (default, stable), WebGL (GPU-accelerated) or DOM, switchable in Settings → Terminal; automatic WebGL context-loss recovery and texture-atlas repair
- **Kitty keyboard protocol** — Shift+Enter, Ctrl+Enter, Ctrl+Shift+Enter sequences
- **Full Unicode support** — Cyrillic, accented characters, emoji
- **Windows terminal clipboard** — Ctrl+C / Ctrl+Shift+C copy selection in EN/RU layouts; Ctrl+C without selection is left to the shell. Ctrl+V / Ctrl+Shift+V and plain right-click without selection use text paste with xterm bracketed-paste handling. Pending reads are discarded on tab, process or focus changes; TUI mouse tracking remains untouched. Native Windows acceptance is tracked in R10.
- **Shell directory tracking** via OSC 7 — file tree syncs automatically
- **Command busy indicator** via OSC 133 — navigation buttons reflect shell state
- **Per-shell command dialect** — everything eTty types into a tab (`cd`, open file, run script, launch agent with a proxy) is built for that tab's shell (POSIX / PowerShell / `cmd` / Git Bash); SSH tabs are always POSIX
- **Tab drag-and-drop** — reorder tabs by dragging the grip handle
- **Configurable new tab placement** — choose whether new tabs open adjacent to the active tab or at the end; hold Cmd/Ctrl while clicking "+" to toggle the behavior (configurable in Settings)
- **Local tab from an SSH tab** — right-click "+" for a "Local tab / SSH: <connection>" menu, or press `Cmd+Shift+T` (`Ctrl+Shift+T`); otherwise a lone SSH tab made "+" always inherit its connection
- **Keyboard shortcut to switch tabs** — bind `Cmd+Option+←/→` or `Cmd+Shift+←/→` to jump to the adjacent tab (wraps around at the ends); off by default, configurable in Settings → Terminal
- **Confirmation before closing a busy tab** — closing a tab (× button or context menu) while an AI agent/process is still running shows a confirmation dialog instead of silently killing it
- **Auto-open tab for busy terminal** — triggering a run-script or cd from the file tree while the active tab is occupied by an agent automatically opens a new tab for the command
- **2,500 lines** scrollback buffer (performance-optimized)
- **Scroll-to-bottom button** — floating button appears when you scroll up into history; click to jump back to the latest output
- **Overlay scrollbars** — the handle shows only while scrolling and native scrollbar controls follow the app theme (Windows/Linux)

### SSH Connections

- **SSH panel** — dedicated sidebar for saved connections; position configurable in Settings → SSH Panel (left, right, or off — off by default). The toolbar toggle button is hidden entirely when the panel is off
- **SSH / tmux switch** — a segmented control in the panel header decides what a click on a connection does: open a regular SSH tab, or (tmux mode) expand the row into the list of tmux sessions on the server; the choice is remembered
- **Add/edit/delete/reorder** — host, port, user, auth type (ssh-agent, private key, or password), private key path, extra `ssh` arguments; drag-and-drop to reorder
- **Encrypted password storage** — saved passwords/passphrases are encrypted at rest via Electron `safeStorage` (OS keychain); on Windows it uses DPAPI, and over SSH they're passed to `ssh` through `askpass.cmd` (OpenSSH ≥ 8.4)
- **Click to connect** — opens a regular terminal tab (color-accented, SSH icon) running the system `ssh` binary — full support for `~/.ssh/config`, ssh-agent, `ProxyJump`, 2FA
- **"+" clones the active connection** — pressing "+" while an SSH tab is active opens another tab to the same host
- **Connection overlay** — spinner while connecting; on a dropped session, an error with exit code and a reconnect button, without closing the tab
- **Export / import (`.ettyx`)** — move saved connections between machines or to the mobile app: an encrypted file (PBKDF2-SHA256 + AES-256-GCM) protected by a passphrase; private keys are included only if you tick the checkbox
- **Session restore** — SSH tabs are saved and restored like local tabs; only the tab that was active reconnects automatically on launch, others reconnect lazily when you switch to them

#### Remote file system and agents

- **File tree and editor over SSH** — browse, create, rename, delete, copy, move, read and write remote files; operations run as short-lived non-interactive calls multiplexed over the system `ssh` (a long-lived `ssh -T … /bin/sh` stdio channel, since OpenSSH for Windows has no ControlMaster), so there's no extra authentication and nothing to install on the server
- **Windows paths** — a renderer-side path service handles `C:\`, UNC and case-insensitive comparison; OSC 7 `file:///C:/…`, Git paths and editor links all resolve
- **Change detection** — polling of expanded directories (`fs.watch` isn't available over SSH) with an immediate refresh after your own changes
- **Git over SSH** — branch, file statuses, editor gutter and the Git panel work for remote repositories (git runs on the server through the tab's SSH channel)
- **Image paste** — `Cmd+V` / `Ctrl+V` with an image in the clipboard uploads it to the server (`/tmp/etty-paste/`) and pastes the remote path, so claude/opencode/agy can attach it
- **CLI agents work remotely** — remote shell hooks (zsh and bash) report the working directory and busy state, so quick replies, Shift+Enter and the busy indicator behave as in local tabs; falls back to an optimistic busy state if the server blocks hooks (`RemoteCommand`/`ForceCommand`)
- **Agents detected on Windows too** — CLI agents are found via PATH/PATHEXT without `sh`, including the `.cmd` shims npm installs

#### Persistent sessions (tmux)

- **Sessions survive disconnects** — a tab attaches to a named tmux session, so a network drop, laptop sleep or app restart doesn't kill what's running on the server; closing a tab detaches instead of killing, and restoring tabs re-attaches the same session
- **Session list without an open tab** — in tmux mode, expand a connection to see all its tmux sessions (not only eTty's own); connect, rename (inline) or kill (with confirmation) from the context menu; the list refreshes automatically
- **Several independent sessions per connection** — new ones are named `etty-<id>`, `-2`, `-3`…; clicking a session that's already open just switches to its tab
- **tmux badge** — persistent tabs get a "tmux" badge and their own accent color
- **Taken over from elsewhere** — if another client attaches to the session, the tab shows a "detached" overlay rather than a generic error
- **tmux not installed?** — eTty detects the server's package manager and offers to type the install command into the tab's own terminal; nothing runs without your confirmation, and any `sudo` password is entered by you
- **Configurable socket** — per-connection tmux socket (`-L`, default `etty`; empty uses the server's default)
- **Running agent restored** — a restored tmux tab whose session still has a CLI agent running (claude, opencode, …) brings back that agent's quick-reply panel by inspecting the full process command line (recognizing versioned native binaries like Claude Code); tab switching resyncs active agent detection

### My Sessions

Open with the terminal icon in the rail or via the command palette. Search current tabs by project, host or agent. Select a saved SSH host to discover its tmux sessions. Resume attaches only to an existing session without detaching other clients.

Settings imports now show a preview first. In Settings → Backup, undo restores the last pre-import snapshot on restart, including SSH profiles and imported keys if the import touched them.

#### AI agent center (desktop)

My Sessions includes Agents, Attention, Working, Ready and Other filters, memory-only observation history and an AI badge for a detected foreground process. Selecting an agent does not establish that it is running. Each observation reports its source, age and confidence. Phase detection requires a verified signal: two isolated, unauthenticated launches each of Claude Code 2.1.351 and Codex 0.180.0 identified the process but did not establish title-based task phases. Busy, waiting, error and limit states are therefore not guessed. Use the command palette (Cmd/Ctrl+K) to find the next confirmed waiting agent without launching a CLI or reconnecting automatically. OS notifications are not enabled.

Local observation is restricted to eTty-owned PTYs. Windows and direct SSH may lack reliable foreground identity. Explicitly fetch a selected SSH host's tmux sessions to observe active pane metadata; existing attached tabs use the established resync path. UI refresh does not open network connections. Remote observations expire after 30 seconds and local observations after 120 seconds. No terminal screen, input, scrollback or saved title history is analyzed. Git summary belongs to the verified active working tree, not an agent's changes. The last 100 observations are held only in memory for this app run. No changes to CLI or server configuration are required.

### Command History

- **Shared global history** (5,000 lines) across all tabs
- **Per-tab history files** — each tab gets its own `HISTFILE`
- **Smart merging** — new commands merge back to global on tab close
- **Session restore** — history survives app restarts
- **Automatic cleanup** of orphaned history files

### File Tree (Sidebar)

- **Lazy-loaded** directory tree with expand/collapse
- **Hidden files** toggle
- **Quick navigation** — `cd ..` and `cd ~` buttons
- **Live sync** — filesystem watcher with 500ms debounce
- **Context menus** — new file/folder, rename, delete, copy, paste, open external, copy relative path
- **Hover overlay** — quick-action buttons appear on hover: cd into directory, copy path, and run script (▶) to execute the file in the active terminal
- **Multi-select** — Ctrl/Cmd+Click, Shift+Click range, Ctrl+A select all
- **Bulk operations** — copy (`Ctrl+C` / `Cmd+C`), paste (`Ctrl+V` / `Cmd+V`), and delete (`Delete`) on the current selection
- **Drag-and-drop** — move files/folders within the tree
- **Undo** — Ctrl+Z to undo last move operation
- **Binary file handling** — images, videos, executables (.dmg, .exe, etc.) open with the OS default application instead of the code editor
- **Resizable** sidebar (150–600px)
- **Path traversal protection** — all paths validated against CWD

### Code Editor

- **CodeMirror 6** with syntax highlighting for 20+ languages:
  JavaScript/TypeScript, Python, Go, Rust, HTML, CSS/SCSS, JSON, YAML, Markdown, Vue, C#
- **Send to terminal** — select code and send it to the active shell (Cmd+Enter)
- **Unsaved changes** indicator
- **Auto-features** — bracket closing, fold gutter, active line highlight, search
- **Clickable file paths** — Cmd/Ctrl+Click a path in the editor (backtick-wrapped, markdown link, `./relative`, or absolute) to open it
- **Resizable** editor panel
- **Scroll position preserved** — switching between open file tabs, or between terminal tabs, restores each file's exact scroll position (CodeMirror scroll snapshot)
- **Draft recovery** — unsaved buffers for local and SSH files can be encrypted with the OS secure storage and restored after a crash; local files and SSH are enabled independently in Settings → Draft recovery (details below)

### Git Integration

- **Status bar** showing `± +N -N` diff stats, updated every 5 seconds
  - **Click on stats** to toggle Git panel
- **Branch management** — switch, create, delete branches
- **Inline diff viewer** with colored additions/deletions
- **Commit, push, discard** — all from the GUI
- **Per-file stats** — additions and deletions count for each changed file

### Git Diff Highlighting

- **File tree indicators** — new files (green), modified (blue), deleted (red + strikethrough)
- **Folder dot markers** — nested changes bubble up to parent directories (deleted > modified > new)
- **Editor gutter bars** — 3px color strips left of line numbers for added (green) and modified (blue) lines
- **Auto-refresh** — polling every 5 seconds + immediate update on file save (`Cmd+S`)
- **Repository-aware** — only active when the working directory is inside a git repo

### Project Search

- **Modal search dialog** — `Cmd+F` (macOS) / `Ctrl+F` (Windows/Linux), or double-tap `Shift`
- **File names + contents** — searches both simultaneously; file-name matches shown first
- **Search options** — case sensitive, whole word, regex toggles; include/exclude glob patterns
- **Live preview** — click a result to preview file contents with highlighted matches
- **Quick open** — double-click or `Enter` opens the file in the editor and closes the dialog
- **Cancellable** — long searches abort automatically when the query changes

### AI Agents

- **Status-bar launcher** — one-click launch of detected CLI agents
- **Auto-detection & PATH resolver** — Claude, Codex, Copilot, Cursor Agent, OpenCode, Qwen, Agento; automatic scanning of common CLI paths (`~/.local/bin`, `~/.cargo/bin`, pnpm, nvm, fnm, brew) and shell profiles (`~/.zprofile`, `~/.zshrc`, `~/.bash_profile`), with dynamic Zsh PATH sync (`_etty_sync_path` with `rehash`) and instant status bar updates when terminal commands complete
- **Custom launch commands** — override default launch commands or binary paths for built-in agents in Settings → AI Agents (e.g. custom executable path or flags)
- **Custom agents** — add your own CLI agent (label, launch command, optional detect command) alongside the built-ins; available in quick replies too
- **Busy lock** — agent buttons disabled while terminal is busy
- **Active agent highlight** — launched agent button glows while running
- **Force-disable** — toggle agents on/off in Settings; disabled agents are cleanly hidden from the status bar
- **Proxy support** — configure HTTP proxy for all agent commands
- **Customizable quick replies** — define agent-specific quick commands (e.g., `/clear`, `Ok`, `Продолжай`) via Settings; drag-and-drop to reorder
- **Quick reply groups** — bundle related replies under a named group; the group collapses into a single status-bar button that opens a dropdown menu with the matching replies
- **Radial quick-access menu** — a multi-level circular menu right on the terminal that mirrors the status-bar quick access (the active agent's quick replies with groups as sub-levels, or agent launch buttons); opened by a real touch gesture over the terminal — double tap with two fingers (default) or three; on/off and gesture in Settings → Terminal. On macOS raw trackpad touches are read by a small native addon (built on install, `npm run build:native`), so it works regardless of the "Tap to click" setting; touchscreens use Pointer Events. The touch stream heals itself: after sleep or screen unlock it restarts with retries while the trackpad driver is still coming up, so gestures no longer stay dead until an app restart
- **Two-finger swipes on the terminal (macOS trackpad)** — swipe up/down sends the arrow keys; swipe left/right sends the arrow keys or switches tabs; each axis is configured separately in Settings → Terminal (off by default)
- **Double-click or right-click to select active agent** — when the terminal is busy but the active agent wasn't auto-detected (e.g., launched manually or via another app), double-click any agent button in the status bar to manually assign it as active. Right-clicking an agent button opens a context menu to launch the agent or select it as already running (especially useful in remote/SSH tabs where busy state may not be reported).
- **Per-agent Shift+Enter mode** — configure how Shift+Enter behaves for each AI agent (Kitty protocol, newline, or Ctrl+J). Qwen and Agento default to Ctrl+J mode; others fall back to the default mode below.

### Interface

- **Activity rail** on the left — files, project search, Git, editor, SSH panel and settings; the active item is marked with a single accent line
- **Command palette** — `Cmd+K` / `Ctrl+K` (or `Cmd+Shift+P`): fuzzy search over every app command (panels, tabs, themes, settings) with shortcuts shown next to each
- **Flat, consistent UI** — one set of design tokens, a single modal/button/toast implementation, visible keyboard focus, context menus operable from the keyboard
- **Busy indicator on tabs** — a pulsing dot while a command or agent is running
- **Panel widths are remembered** between launches

### Settings

- **14 built-in themes** — **eTty Dark** and **eTty Light** (default), Dark, Light, Catppuccin Mocha/Latte, Monokai Pro, Dracula, One Dark, Nord, Solarized Dark/Light, Gruvbox Dark, GitHub Light, Tokyo Night, Night Owl; every theme gets readable text contrast (≥ 4.5:1) automatically
- **Light, dark or "follow the system"** — Settings → Appearance; theme picker with live mini-terminal previews
- **Terminal font** — size, line height and font family, applied on the fly (Settings → Terminal)
- **Settings sections** — navigation by section, search across all settings, "Saved" stamp, Esc to close, and a read-only list of keyboard shortcuts
- **Focus indicator** — soft glow frame, 2px frame, top line, or none
- **Swipe modifier** — vertical two-finger swipes can require Shift, Option or Cmd/Ctrl so they never fight with scrolling (Settings → Terminal)
- **File tree behavior** — collapse children on close, single/double-click to open
- **Prompt style** — default (from `~/.zshrc`), short, minimal, arrow (for new tabs)
- **Status bar size** — compact, standard, or large; adjustable in Settings → Appearance
- **New tab placement** — `modifierAdjacent` (Cmd/Ctrl opens next to active tab) or `modifierEnd` (Cmd/Ctrl appends to end); configurable in Settings → Terminal
- **Tab switch hotkey** — off, `Cmd+Option+←/→`, or `Cmd+Shift+←/→`; configurable in Settings → Terminal
- **Open links in system browser** — `click` or `cmd-click` (Cmd/Ctrl+click, default) on a terminal link opens it in the default browser; configurable in Settings → Terminal
- **Default Shift+Enter mode** — Kitty protocol, newline, or Ctrl+J; the fallback for agents without a per-agent override, configurable in Settings → Terminal
- **SSH panel position** — off (default), left, or right; configurable in Settings → SSH Panel
- **SSH panel mode** — SSH (regular tabs) or tmux (persistent sessions); switched right in the panel header
- **AI agent quick replies** — CRUD editor with per-agent toggles; drag-and-drop reordering and grouping into a tree
- **Full settings backup (`*.ettybackup`)** — Settings → Backup exports `config.json` (appearance, terminal, file tree, SSH panel, agents with proxy, quick replies) and your custom themes into one file; SSH connections are optional and, when included, the file is encrypted with a passphrase (PBKDF2-SHA256 + AES-256-GCM), private keys only if you tick the box. Import replaces the config and themes (themes upserted by `id`), merges connections by `id`, keeps a copy of the previous settings in `userData/eTty/backups/<timestamp>/`, and restarts the app so everything applies
- **Auto-persisted** to disk with debounced saves

### Session Persistence

- **Tab state** saved on quit, restored on next launch (with confirmation dialog)
- **Per-tab tree state** — expanded directories and scroll position remembered when switching tabs
- **Menu option** to manually restore tabs

### Node Version Manager

- **Detects nvm, fnm, and asdf** — reads the manager already installed on your system (plus fnm, nvm-windows and Volta on Windows)
- **Switch, install, uninstall** Node.js versions from a dialog, no manual shell commands
- **Current version** shown per-project, respecting `.nvmrc` where present
- **Status bar indicator** — shows the version actually running in the active tab (local or SSH), reported by the shell hook; click to open the version dialog

### Cross-Platform

- **macOS, Windows, Linux** — native window controls and shell resolution per platform
- **Shell auto-detection** — resolves the login shell and its `PATH` correctly even when launched from a GUI (Dock/Start Menu), not just from a terminal
- **Windows first-class** — PowerShell 7 / Windows PowerShell 5.1 / Git Bash / `cmd.exe` with cwd sync (OSC 7), busy indicator (OSC 133), node version reporting and per-tab history; Windows paths, agent detection and the remote file tree work without a POSIX shell anywhere
- **Window state** — window size and maximized state are restored across launches (`window-state.json`); on Windows fractional-DPI rounding is compensated so the window keeps its size on restart and while moving

## Mobile app (iOS / Android)

**eTty Mobile** (`mobile/`, Flutter) is the phone-sized sibling of the desktop app — an SSH terminal with persistent tmux sessions.

- **SSH + tmux** — pure-Dart client (`dartssh2`), several tabs per connection, sessions survive app restarts and are shared with the desktop app (same protocol and tmux socket)
- **Session picker** — list and open the server's tmux sessions, or start a new one in a folder chosen in the file tree
- **Remote file tree and editor** — browse (including hidden files), edit and share files over SFTP
- **Bidirectional clipboard** — TUI apps copy to system clipboard via OSC 52; radial command wheel features a built-in "Clipboard" group with `Paste` (bracketed paste) and `Copy` (terminal selection to clipboard)
- **Floating action button** — a draggable button over the terminal: tap sends Shift+Enter, double-tap pastes from the clipboard, long-press opens a grid panel of your own actions (keys, `Paste`, `Copy`, `Attach file`); enablement, tap bindings, panel contents and position live in Settings → Floating button
- **Touch gestures in the terminal** — one-finger scroll (tmux history, mouse wheel for TUI apps — Page Up/Down on full-screen TUIs including alternate-screen apps that enable DECSET 1007, local scrollback), two-finger swipe sends an arrow key, tap clicks in mouse-aware TUIs (htop, mc, vim), long-press selects text, a plain three-finger tap opens the quick-action wheel (Ctrl+C, Esc, Shift+Tab, Ctrl+O, Ctrl+D, Ctrl+L, attach a photo/file — pick a sector with a tap), two-finger double-tap opens a two-level wheel of your own commands (Settings → Quick commands); a key row above the keyboard has Esc, Tab, arrows, modifiers and Shift+Enter
- **Output search and tmux history** — the magnifier under the terminal searches local output (up to 5000 lines) or the visible TUI screen case-insensitively, arrows cycle matches, the position is kept while new output arrives with a "back to latest output" button; in tmux, "Open tmux history" opens a snapshot of the active pane's last 2000 saved lines with its own search, without sending keys or changing the running session
- **Multiline draft** — a pencil button opens a per-tab multiline editor synced with the system clipboard; closing the editor sends nothing, "Paste to terminal" does not add Enter, and multiline text and tabs are inserted only when the program supports bracketed paste
- **Security** — biometric lock (Android `FlutterFragmentActivity` / iOS Face ID/Touch ID); secrets in the OS secure storage; import of desktop connections via `.ettyx`

Build and run instructions: [mobile/README.md](mobile/README.md).

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Cmd+K` / `Ctrl+K`, `Cmd+Shift+P` | Command palette |
| `Cmd+,` / `Ctrl+,` | Open settings |
| `Cmd+Shift+G` / `Ctrl+Shift+G` | Toggle Git panel |
| `Cmd+F` / `Ctrl+F` | Open project search dialog |
| `Cmd+E` / `Ctrl+E` | Toggle editor panel |
| `Cmd+S` / `Ctrl+S` | Save file in editor |
| `Cmd+Enter` | Send selection from editor to terminal |
| `Shift+Enter` | Kitty protocol: `\x1b[13;2u` |
| `Ctrl+Enter` | Kitty protocol: `\x1b[13;5u` |
| `Ctrl+Shift+Enter` | Kitty protocol: `\x1b[13;6u` |
| `Cmd+ArrowLeft` (macOS) | Home — `\x1b[H` |
| `Cmd+ArrowRight` (macOS) | End — `\x1b[F` |
| `Cmd+Option+←/→` or `Cmd+Shift+←/→` (configurable, off by default) | Switch to adjacent tab (wraps around) |
| `Cmd+Shift+T` | New local tab (even when the active tab is SSH); right-click on `+` also offers local / SSH connections |

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Desktop shell | Electron 45 |
| Build tooling | electron-vite (Vite-based) |
| Terminal UI | xterm.js 5.5 + Canvas/WebGL/DOM, Fit, WebLinks, Search addons |
| PTY backend | node-pty 1.1 (native module) |
| Code editor | CodeMirror 6 with 13 language packages (JS/TS, Python, Go, Rust, HTML, CSS, JSON, YAML, Markdown, Vue, C#) |
| Git operations | simple-git |
| Mobile app | Flutter (Dart 3.13+, `dartssh2`) for iOS and Android |
| UI font | Roboto (global application font) |
| Packaging | electron-builder |
| Logging | electron-log |
| Auto-update | electron-updater (stub) |

## Getting Started

### Prerequisites

- **Node.js ≥ 22.12** (see `.nvmrc`)
- **macOS 13 Ventura or later** for desktop on Mac (Intel x64 and Apple Silicon arm64).
- Native module toolchain for `node-pty` (rebuilt automatically via `postinstall`):
  - **macOS**: Xcode Command Line Tools — `xcode-select --install`
  - **Windows**: Visual Studio Build Tools with the "Desktop development with C++" workload, plus Python 3
  - **Linux**: `build-essential`, `python3`

### Development

```bash
npm install
npm run dev
```

### Desktop regression checks

Use Node.js **22.22.2** (see `.nvmrc`, matching CI) and install the locked dependencies with `npm ci`.

```bash
npm ci
npm test
node scripts/gen-remote-fixtures.mjs --check
npm run build
npm run smoke:electron
npm run test:electron
```

- `npm test` discovers all desktop JS test files and runs them sequentially in separate Node processes; it fails on empty suites or any failed file. It does not run Electron or Flutter. Install `tmux` on POSIX to exercise real tmux scenarios; Linux CI installs and verifies it.
- Fixture checking compares the shared SSH/tmux protocol with the committed mobile golden files without modifying them.
- Build compiles the main, preload and renderer. Smoke starts Electron and verifies the native PTY, preload, settings backup and session list.
- Electron E2E tests multi-file save/cancel, external file conflicts, graceful window close and restoration of two terminals. They launch with a temporary profile and synthetic files; no personal SSH sessions are used. Run after building.
- On Linux without a display, install Xvfb, xauth and the Electron runtime libraries and run `xvfb-run -a npm run smoke:electron` and `xvfb-run -a npm run test:electron`. Do not disable the Chromium sandbox to work around missing prerequisites.

Desktop CI runs on PRs and pushes to main: full JS tests on Linux, build/smoke on Linux, macOS and Windows, and E2E on Linux. Mobile CI runs the golden fixture check and Flutter analyze/tests separately. The Release workflow runs on a published GitHub Release (or manual `workflow_dispatch`) and publishes Windows x64 NSIS, macOS arm64/x64 DMG and Android APK artifacts.

### Draft recovery (desktop)

Open Settings → Draft recovery. Local and SSH files are enabled independently, both off by default. SSH text is stored on this device; it may contain confidential information. Drafts are encrypted with the operating system's secure storage in the eTty profile (`eTty/drafts` inside Electron userData), never in portable settings backups. If secure storage or disk space is unavailable, new copies fail closed; manual saving remains available. Limits: 2 MiB UTF-8 per document and 50 MiB encrypted data per profile. A snapshot is attempted after one second of inactivity, or within five seconds of continuous input when the queue is free. Edits not yet confirmed may be lost. Copies expire after 30 days; a warning starts at day 27, and removal never occurs before 24 hours after the first displayed warning for that version. Open the list from Settings or the command palette; view, compare, restore to the editor, or explicitly delete a copy. Recovery does not write the original or start an SSH connection. Disable capture without deleting existing copies, or delete them separately. Deletion does not guarantee physical erasure on SSDs. The E2E suite simulates two crashes with an isolated encrypted backend double; it does not certify the OS keychain or the other platforms.

### Building

```bash
# 1. Compile with electron-vite
npm run build

# 2. Package distributable
npm run dist          # macOS .dmg (arm64 + x64)
npm run dist:win      # Windows NSIS installer
npm run dist:linux    # Linux AppImage + .deb
```

Output goes to `dist/`.

### Code Signing (macOS)

Without certificates the app is signed ad-hoc — fine for local testing.
For a signed and notarized release:

```bash
export CSC_LINK=/path/to/certificate.p12
export CSC_KEY_PASSWORD=...
export APPLE_ID=you@example.com
export APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx
export APPLE_TEAM_ID=XXXXXXXXXX
npm run build && npm run dist -- -c.mac.notarize=true
```

### Verify Signing

```bash
codesign -dv --verbose=4 dist/mac-arm64/eTty.app
spctl -a -vvv -t install dist/mac-arm64/eTty.app
```

## Architecture

```
┌────────────────────────────────────────────────────────────────────────┐
│                         Main Process                                   │
│  ┌──────────┐ ┌──────────┐ ┌──────────────────────────┐              │
│  │PtyManager│ │FileManager│ │   HistoryManager        │              │
│  │ node-pty │ │ fs ops   │ │   global + per-tab      │              │
│  └──────────┘ └──────────┘ └──────────────────────────┘              │
│  ┌──────────┐ ┌──────────────┐ ┌────────────┐                       │
│  │ TabState │ │SettingsStore │ │AgentService│                       │
│  │ persist  │ │ = ConfigLoader│ │detect CLI │                       │
│  │          │ │ + ThemeLoader │ │            │                       │
│  └──────────┘ └──────────────┘ └────────────┘                       │
│  ┌────────────────────┐ ┌──────────────────────────────────────┐    │
│  │ShellPathResolver    │ │ NodeVersionManager                    │    │
│  │login shell + PATH   │ │ nvm / fnm / asdf detect, switch       │    │
│  │(GUI-launch fix)     │ │                                        │    │
│  └────────────────────┘ └──────────────────────────────────────┘    │
│  ┌─────────────────────────────────────────────────────────────────┐   │
│  │ AppService — window, menu, auto-updater, state save on quit       │   │
│  └─────────────────────────────────────────────────────────────────┘   │
│  ┌────────┐┌────────┐┌────────┐┌────────┐┌────────┐┌────────┐┌──────┐│
│  │pty     ││fs      ││git     ││tabs    ││settings││agents  ││...   ││
│  │-handl. ││-handl. ││-handl. ││-handl. ││-handl. ││-handl. ││search││
│  └────────┘└────────┘└────────┘└────────┘└────────┘└────────┘└──────┘│
└──────────────────────────┬───────────────────────────────────────────┘
                           │ IPC (70+ channels, constants in shared/)
┌──────────────────────────┴───────────────────────────────────────────┐
│                    Preload (contextBridge)                             │
│              ~90 methods on window.electronAPI                       │
└──────────────────────────┴───────────────────────────────────────────┘
                           │
┌──────────────────────────┴───────────────────────────────────────────┐
│                       Renderer Process                                 │
│  ┌─────────────────────────────────────────────────────────────────┐  │
│  │ Core Infrastructure                                              │  │
│  │  EventBus  │  StateStore  │  DI Container  │  ElectronApiAdapter │  │
│  │  GitStatusService (polling)                                      │  │
│  └─────────────────────────────────────────────────────────────────┘  │
│  ┌────────┐ ┌────────┐ ┌──────────┐ ┌──────────────────┐ ┌────────┐  │
│  │Terminal│ │FileTree│ │EditorPanel│ │ GitPanel (master/ │ │Settings│  │
│  │xterm.js│ │ lazy   │ │CodeMirror │ │ detail, features/ │ │Page    │  │
│  │ tabs   │ │ DnD    │ │ 20+ langs │ │ git/*)            │ │overlay │  │
│  └────────┘ └────────┘ └──────────┘ └──────────────────┘ └────────┘  │
│  ┌────────┐ ┌────────────────┐ ┌────────────────┐ ┌─────────────┐   │
│  │ TabBar │ │ ProjectSearch  │ │NodeVersionDialog│ │  StatusBar  │   │
│  │reorder │ │  dialog        │ │ nvm/fnm/asdf UI │ │git±│cwd│AI  │   │
│  └────────┘ └────────────────┘ └────────────────┘ └─────────────┘   │
└────────────────────────────────────────────────────────────────────┘
```

## Architecture Patterns

The codebase follows a layered architecture after a 4-block refactoring:

- **DI Container** (`renderer/core/container.js`) — components receive dependencies via constructor injection, not global variables
- **EventBus** (`renderer/core/event-bus.js`) — pub/sub communication between decoupled components
- **StateStore** (`renderer/core/state-store.js`) — centralized reactive state with subscriptions (`ui.theme`, `ui.sidebarVisible`, etc.)
- **IPC_CHANNEL constants** (`shared/ipc-channels.js`) — single source of truth for all IPC channel names, no string literals
- **IPC handler modules** (`main/ipc-handlers/*.js`) — each domain group in its own file with `register*Handlers(ipcMain, deps)` signature
- **AppService** (`main/services/app-service.js`) — application lifecycle in main process (window, menu, updater, state save)

## Data Storage

All user data is stored in `~/.config/eTty/` (Electron `userData`):

| File | Purpose |
|------|---------|
| `config.json` | App settings (theme, focus indicator, file tree behavior, prompt style, agent proxy, force-disabled/force-enabled agents, custom agents, quick replies, SSH panel position and mode); versioned, deep-merged with defaults on load |
| `themes/*.json` | User-defined custom themes, loaded alongside the 14 built-ins |
| `ssh-connections.json` | Saved SSH connections; passwords/passphrases encrypted via `safeStorage` |
| `tabs-state.json` | Saved tab state for session restore |
| `history/global.zsh_history` | Shared command history (5000 lines) |
| `history/tabs/<id>.zsh_history` | Per-tab command history |
| `backups/<timestamp>/` | Snapshot of `config.json` and `themes/` taken before a settings-backup import (manual rollback) |
| `window-state.json` | Window size and maximized state restored on launch |
| `eTty/drafts/` | Encrypted editor draft snapshots for local and SSH files, excluded from portable backups |

## Notes

- `node-pty` is a **native module**. The `dist*` scripts rebuild it for Electron’s ABI and each target architecture before packaging.
- `build/entitlements.mac.plist` contains macOS entitlements required for node-pty under hardened runtime (JIT, unsigned memory, library validation).
- Auto-update is **stubbed** — logs only, no update server configured yet.
- Settings overlay blocks tab switching to prevent focus leaking to hidden terminals.
- Saved SSH passwords are auto-filled via `SSH_ASKPASS` on macOS/Linux (OpenSSH ≥ 8.4); on Windows the same works via an `askpass.cmd` helper when OpenSSH ≥ 8.4 is installed (otherwise the terminal prompts for the password).
- The remote file tree, remote agent tracking and the tmux session list use a second service connection. On macOS/Linux it multiplexes over SSH ControlMaster; OpenSSH for Windows has no ControlMaster, so there eTty opens a separate long-lived `ssh -T … /bin/sh` channel. It authenticates non-interactively (key / `ssh-agent`, or a saved password via `askpass`), so on Windows an SSH tab without either stays terminal-only.
- Passing the working directory and busy state through tmux needs tmux ≥ 3.3 on the server (DCS passthrough); on older versions persistent sessions still work, with the optimistic busy fallback.

## License

Private

### Desktop performance diagnostics (local only)

Build with Node 22.22.2 and run `npm run build`, then `npm run perf:desktop -- --quick` (default) or `--full`. Use `--scenario=startup,idle,terminal,lifecycle,diagnostics,trackpad` to select scenarios. The full macOS series is sequential and can take roughly 12–15 minutes; Trackpad alone runs 30 independent processes. Runs create separate temporary profiles and synthetic local fixtures without SSH or Keychain; the result JSON path is printed. The performance harness supports the POSIX shell path and explicitly skips unvalidated Windows scenarios; Trackpad is macOS only. Generate tables with `node scripts/perf-report.mjs <before.json> [after.json]`. No automatic telemetry or speed gates; run only when ready for foreground Electron windows.

T3 is renderer/tab readiness; T4 is a unique confirmed PTY response parsed by xterm. Latency is from synthetic xterm input, not physical key-to-photon time. CPU is Electron per-process percentage; working set is MiB (shared pages may overlap), main RSS and JS heap separate. PTY queue lengths are UTF-16 code units. The renderer diagnostic throughput is Ki UTF-16 code units/s, not UTF-8 bytes. Missing values are not zero. Exit after a successful phase can still fail, and callback count 0 does not prove Trackpad input works.
