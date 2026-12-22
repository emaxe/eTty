const { app, dialog } = require('electron')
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
      clearTimeout(guard)
      console.log('[eTty smoke] window, preload and terminal OK:', process.versions.electron, process.arch)
      app.quit()
    } catch (error) {
      fail(error)
    }
  })
})
require(join(root, 'out/main/index.js'))
