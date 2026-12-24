const { app, dialog, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const root = process.env.ETTY_SMOKE_ROOT
const profile = process.env.ETTY_SMOKE_PROFILE
if (!root || !profile) throw new Error('Use npm run smoke:electron')
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.setAppPath(root)
app.setPath('temp', process.env.TMPDIR)
app.setPath('home', process.env.HOME)
app.setPath('logs', join(profile, 'logs'))
mkdirSync(join(profile, 'logs'), { recursive: true })

function fail(error) {
  console.error('[eTty smoke]', error)
  app.exit(1)
}
// Keep the success marker out of the typed command. A PTY may echo input
// before running it. Windows PowerShell's encoded command also avoids
// incompatible quoting rules in cmd.exe and PowerShell.
const runtimeMarker = 'ETTY-RUNTIME-OK'
const windowsProbe = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
  Buffer.from("Write-Output ('ETTY-RUNTIME-' + 'OK')", 'utf16le').toString('base64')
const unixProbe = "printf '%s%s\\n' ETTY-RUNTIME- OK"
for (const probe of [windowsProbe, unixProbe]) {
  assert.ok(!probe.includes(runtimeMarker), 'PTY probe must not echo the success marker')
}
const runtimeProbe = process.platform === 'win32' ? windowsProbe : unixProbe

const guard = setTimeout(() => fail(new Error('Window or PTY timed out')), 35000)
process.on('unhandledRejection', fail)
process.on('uncaughtException', fail)

app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-fail-load', (_, code, description) => fail(new Error(code + ': ' + description)))
  win.webContents.once('did-finish-load', async () => {
    try {
      const verdict = await win.webContents.executeJavaScript(`(async () => {
        const api = window.electronAPI;
        if (!api?.ptyCreate || !api.onPtyData) throw new Error('Preload bridge missing');
        let ready = false;
        for (let i = 0; i < 100; i++) {
          if (document.querySelector('.xterm')) { ready = true; break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (!ready) throw new Error('xterm did not mount');
        const { pid } = await api.ptyCreate({ cols: 80, rows: 24, tabId: 'runtime-smoke' });
        if (!pid) throw new Error('pty:create did not return a pid');
        let cleanup;
        try {
          await new Promise((resolve, reject) => {
            let output = '';
            const timeout = setTimeout(() => reject(new Error('No response from native PTY')), 7000);
            const off = api.onPtyData((source, data) => {
              if (source !== pid) return;
              output = (output + data).slice(-4096);
              if (output.includes(${JSON.stringify(runtimeMarker)})) resolve();
            });
            cleanup = () => { clearTimeout(timeout); off?.(); };
            const cr = String.fromCharCode(13);
            const command = ${JSON.stringify(runtimeProbe)};
            api.ptyWrite(pid, command + cr);
          });
        } finally {
          cleanup?.();
          await api.ptyKill(pid);
        }
        return true;
      })()`);
      assert.equal(verdict, true)
      if (process.platform === 'darwin') {
        const addon = require(join(root, 'native/trackpad/dist/trackpad.node'))
        assert.equal(typeof addon.start, 'function')
        const count = addon.deviceCount()
        assert.ok(Number.isInteger(count) && count >= 0)
        console.log('[eTty smoke] Trackpad addon loaded; native device count:', count)
      }
      const configPath = join(profile, 'eTty/config.json')
      const original = JSON.parse(readFileSync(configPath, 'utf8'))
      const changed = structuredClone(original)
      changed.terminal.fontSize = original.terminal.fontSize === 24 ? 22 : 24
      const backupPath = join(profile, 'smoke.ettybackup')
      writeFileSync(backupPath, JSON.stringify({ format: 'etty-backup', version: 1, config: changed, themes: [] }))
      const originalPicker = dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [backupPath] })
      try {
        const check = await win.webContents.executeJavaScript(`(async() => {
          const api = window.electronAPI;
          const picked = await api.settingsBackupPickImport();
          if (picked.canceled || picked.encrypted) throw new Error('Backup picker');
          const preview = await api.settingsBackupPreview('');
          if (!preview.success || !preview.summary.sections.includes('terminal')) throw new Error('Missing preview: ' + JSON.stringify(preview));
          return preview.token;
        })()`);
        assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), original)
        writeFileSync(backupPath, 'replaced after preview')
        const changedState = await win.webContents.executeJavaScript(`window.electronAPI.settingsBackupImport(${JSON.stringify(check)})`)
        assert.equal(changedState.success, true, changedState.error)
        assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).terminal.fontSize, changed.terminal.fontSize)
        const undo = await win.webContents.executeJavaScript(`(async() => {
          const a = window.electronAPI;
          const reused = await a.settingsBackupImport(${JSON.stringify(check)});
          if (reused.success) throw new Error('Preview token reused');
          const info = await a.settingsBackupUndoInfo();
          if (!info.snapshot) throw new Error('No undo available');
          return a.settingsBackupUndo();
        })()`)
        assert.equal(undo.success, true, undo.error)
        assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), original)
        console.log('[eTty smoke] backup preview, single-use apply and undo OK')
      } finally { dialog.showOpenDialog = originalPicker }
      const sessionCheck = await win.webContents.executeJavaScript(`(async () => {
        const rail = document.querySelector('#btn-rail-sessions');
        if (!rail) throw new Error('Sessions entry is absent');
        rail.click();
        const panel = document.querySelector('.modal-overlay:not(.hidden) .sessions-dialog');
        if (!panel?.querySelector('.session-row') || !panel.textContent.includes('Этот компьютер')) throw new Error('Opened tab absent from sessions');
        const list = panel.querySelector('.sessions-list');
        const search = panel.querySelector('input[type=search]');
        search.value = 'no-such-session-for-smoke';
        search.dispatchEvent(new Event('input'));
        if (list.querySelector('.session-row')) throw new Error('Session filter did not hide non-matching tab');
        search.value = '';
        search.dispatchEvent(new Event('input'));
        const select = panel.querySelector('.session-row button');
        if (!select) throw new Error('No way to resume tab');
        select.click();
        if (document.querySelector('.modal-overlay:not(.hidden) .sessions-dialog')) throw new Error('Session dialog did not close');
        return true;
      })()`);
      assert.equal(sessionCheck, true)
      console.log('[eTty smoke] sessions list, filter and local resume OK')
      // R10: exercise the real renderer handlers with deliberately delayed
      // bounds replies. Intercept moves in this disposable Electron only.
      const getBoundsChannel = 'window:get-bounds'
      const moveChannel = 'window:move'
      const originalMoveListeners = ipcMain.listeners(moveChannel)
      win.setIgnoreMouseEvents(true)
      const pendingPositions = []
      const moves = []
      ipcMain.removeHandler(getBoundsChannel)
      ipcMain.handle(getBoundsChannel, () => new Promise(resolve => pendingPositions.push(resolve)))
      ipcMain.removeAllListeners(moveChannel)
      ipcMain.on(moveChannel, (_, position) => moves.push(position))
      const boundsReply = (x, y) => ({ x, y, width: 900, height: 600 })
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
      const waitFor = async (condition, label) => {
        for (let n = 0; n < 100; n++) {
          if (condition()) return
          await delay(20)
        }
        throw new Error('R10: ' + label)
      }
      const mouse = (type, x, y, buttons, target = 'document') => win.webContents.executeJavaScript(
        target + '.dispatchEvent(new MouseEvent(' + JSON.stringify(type) + ',{bubbles:true,button:0,buttons:' + buttons + ',screenX:' + x + ',screenY:' + y + '}))'
      )
      const titlebar = 'document.getElementById("titlebar")'
      const start = async (x, y, target = titlebar) => {
        const count = pendingPositions.length
        await mouse('mousedown', x, y, 1, target)
        await waitFor(() => pendingPositions.length > count, 'position requested')
        return pendingPositions.pop()
      }
      try {
        const late = await start(100, 100)
        await mouse('mouseup', 100, 100, 0)
        late(boundsReply(50, 60))
        await delay(80)
        await mouse('mousemove', 130, 120, 0)
        await delay(80)
        assert.equal(moves.length, 0, 'R10: release before IPC reply must not move window')

        const old = await start(100, 100)
        await mouse('mouseup', 100, 100, 0)
        const current = await start(200, 300, 'document.getElementById("tab-bar")')
        current(boundsReply(500, 600))
        await delay(80)
        old(boundsReply(1, 2))
        await delay(80)
        await mouse('mousemove', 220, 330, 1)
        await waitFor(() => moves.length === 1, 'valid latest gesture moves once')
        assert.deepEqual(moves[0], { x: 520, y: 630, width: 900, height: 600 })
        await mouse('mousemove', 225, 335, 1)
        await waitFor(() => moves.length === 2, 'repeated move')
        assert.deepEqual(moves[1], { x: 525, y: 635, width: 900, height: 600 })
        await mouse('mouseup', 225, 335, 0)
        await mouse('mousemove', 250, 350, 0)
        await delay(80)
        assert.equal(moves.length, 2)

        const blurred = await start(100, 100)
        await win.webContents.executeJavaScript('window.dispatchEvent(new Event("blur"))')
        blurred(boundsReply(100, 100))
        await delay(80)
        await mouse('mousemove', 120, 120, 1)
        await delay(80)
        assert.equal(moves.length, 2, 'R10: blur invalidates pending drag')
        await mouse('mouseup', 120, 120, 0)
        console.log('[eTty smoke] R10 titlebar late release, old reply, blur and repeated moves OK')
      } finally {
        ipcMain.removeHandler(getBoundsChannel)
        ipcMain.handle(getBoundsChannel, () => win.getBounds())
        ipcMain.removeAllListeners(moveChannel)
        originalMoveListeners.forEach(listener => ipcMain.on(moveChannel, listener))
        win.setIgnoreMouseEvents(false)
      }
      {
        // R10.5: real moves through the actual IPC handler must not change size
        // (Electron on Windows at fractional DPI inflates windows on setPosition).
        const startBounds = win.getBounds()
        const stepX = startBounds.x > 20 ? -12 : 12
        const stepY = startBounds.y > 20 ? -8 : 8
        const targets = []
        for (let i = 0; i < 10; i++) {
          targets.push(i % 2 === 0
            ? { x: startBounds.x + stepX, y: startBounds.y + stepY }
            : { x: startBounds.x, y: startBounds.y })
        }
        for (const target of targets) {
          await win.webContents.executeJavaScript(
            'window.electronAPI.windowMove(' + target.x + ',' + target.y + ',' + startBounds.width + ',' + startBounds.height + ')')
          await delay(25)
        }
        await delay(100)
        const endBounds = win.getBounds()
        assert.equal(endBounds.width, startBounds.width, 'R10: real window move must keep width')
        assert.equal(endBounds.height, startBounds.height, 'R10: real window move must keep height')
        console.log('[eTty smoke] R10 real window move preserves size OK')
      }
      if (process.platform !== 'win32') {
        const utf8Check = await win.webContents.executeJavaScript(`(async () => {
          const tab = window.__tabBar.getActive();
          const term = tab.term;
          const expected = 'Привет, ёж';
          const code = [0xd0,0x9f,0xd1,0x80,0xd0,0xb8,0xd0,0xb2,0xd0,0xb5,0xd1,0x82,0x2c,0x20,0xd1,0x91,0xd0,0xb6,0x0a];
          const command = "printf '" + code.map(b => String.fromCharCode(92) + b.toString(8).padStart(3,'0')).join('') + "'";
          window.electronAPI.ptyWrite(tab.pid, command + String.fromCharCode(13));
          let row = -1;
          for (let attempt = 0; attempt < 100 && row < 0; attempt++) {
            for (let i = 0; i < term.buffer.active.length; i++) {
              if (term.buffer.active.getLine(i)?.translateToString(true) === expected) { row = i; break; }
            }
            if (row < 0) await new Promise(resolve => setTimeout(resolve, 30));
          }
          if (row < 0) throw new Error('R10: UTF-8 control line not displayed');
          term.select(0, row, expected.length);
          if (term.getSelection() !== expected) throw new Error('R10: selection lost Cyrillic');
          term.clearSelection();
          const originalBracketed = term.modes.bracketedPasteMode;
          const esc = String.fromCharCode(27);
          const data = [];
          const subscription = term.onData(value => data.push(value));
          try {
            await new Promise(resolve => term.write(esc + '[?2004h', resolve));
            term.paste('# Привет, ёж 123' + String.fromCharCode(10) + '# тест');
            const expectedPaste = esc + '[200~# Привет, ёж 123' + String.fromCharCode(13) + '# тест' + esc + '[201~';
            if (data.length !== 1 || data[0] !== expectedPaste) throw new Error('R10: wrong xterm paste framing');
            return true;
          } finally {
            subscription.dispose();
            if (!originalBracketed) await new Promise(resolve => term.write(esc + '[?2004l', resolve));
            window.electronAPI.ptyWrite(tab.pid, String.fromCharCode(3));
          }
        })()`)
        assert.equal(utf8Check, true)
        console.log('[eTty smoke] R10 native Unicode output, xterm selection and bracketed paste OK')
      }
      clearTimeout(guard)
      console.log('[eTty smoke] window, preload and terminal OK:', process.versions.electron, process.arch)
      app.quit()
    } catch (error) {
      fail(error)
    }
  })
})
require(join(root, 'out/main/index.js'))
