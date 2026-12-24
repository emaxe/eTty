const { app, dialog, safeStorage, ipcMain } = require('electron')
const { randomBytes,createCipheriv,createDecipheriv } = require('node:crypto')
const assert = require('node:assert/strict')
const { mkdirSync, readFileSync, writeFileSync, utimesSync, statSync, existsSync, rmSync } = require('node:fs')
const { ST, BEL, report: oscReport, REPORT_FIXTURE_C } = require('./fixtures/osc7501.cjs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const { setTimeout: pause } = require('node:timers/promises')

const root = process.env.ETTY_E2E_ROOT
const profile = process.env.ETTY_E2E_PROFILE
const home = process.env.HOME
const phase = process.env.ETTY_E2E_PHASE
if (!root || !profile || !home || !['edit-and-close', 'restore','draft-capture','draft-recover','draft-recover-save','draft-verify','draft-security','draft-warning','draft-discard','agent-center','osc7501'].includes(phase)) {
  throw new Error('Use npm run test:electron')
}
mkdirSync(join(profile, 'logs'), { recursive: true })
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.setPath('logs', join(profile, 'logs'))
app.setPath('home', home)
app.setPath('temp', process.env.TMPDIR)
app.setAppPath(root)

// Test-only native adapter double: no production override or real Keychain.
if(phase.startsWith('draft-')){
  const key=Buffer.from(process.env.ETTY_E2E_DRAFT_KEY||'','base64');assert.equal(key.length,32)
  safeStorage.isAsyncEncryptionAvailable=async()=>phase!=='draft-security'
  safeStorage.getSelectedStorageBackend=()=> 'gnome_libsecret'
  safeStorage.encryptStringAsync=async text=>{const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([iv,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()])}
  safeStorage.decryptStringAsync=async buf=>{const dec=createDecipheriv('aes-256-gcm',key,buf.subarray(0,12));dec.setAuthTag(buf.subarray(-16));return {result:Buffer.concat([dec.update(buf.subarray(12,-16)),dec.final()]).toString('utf8'),shouldReEncrypt:false}}
  if(phase==='draft-warning'){
    const records=join(profile,'eTty','drafts','records');mkdirSync(records,{recursive:true,mode:0o700})
    const savedAt = Date.now() - 40 * 86400000
    for (let i = 0; i < 201; i++) {
      const id = '788bff5a-838d-4e9f-a10c-' + String(i).padStart(12, '0')
      const record = {
        formatVersion: 1, id, revision: 1,
        resource: { kind: 'local', path: join(home, i === 0 ? 'missing-warning.txt' : 'missing-warning-' + i + '.txt') },
        text: 'warning sample', baseDigest: null, baseMtime: null, savedAt, warningShownAt: null,
      }
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([iv, cipher.update(JSON.stringify(record), 'utf8'), cipher.final(), cipher.getAuthTag()])
      writeFileSync(join(records, id + '.draft'), ciphertext, { mode: 0o600 })
    }
    writeFileSync(join(profile,'eTty','drafts','preferences.json'),JSON.stringify({formatVersion:1,local:false,ssh:false}),{mode:0o600})
  }
}

// R03 SSH UI fixture: substitute only transport IPC on a disposable profile.
// All ordinary local PTY tests remain real. No SSH command or agent is launched.
const remoteFixture = {
  id: 'r03-test-host', label: 'R03 test server', host: 'fixture.invalid',
  user: 'qa', port: 22, tmuxSocket: 'fixture', persistence: 'tmux'
}
const remoteFixtureKey = JSON.stringify([remoteFixture.id, remoteFixture.host, 22, remoteFixture.user, remoteFixture.tmuxSocket, ''])
const remoteFixturePid = 2147480000
let remoteFixtureCommand = 'codex'
let remoteFixtureOrder = 0
if (phase === 'agent-center') {
  const originalHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, handler) => {
    if (channel === 'ssh:list') return originalHandle(channel, async () => [remoteFixture])
    if (channel === 'ssh:sessions-list') return originalHandle(channel, async (_, id, force, metadata) => {
      assert.equal(id, remoteFixture.id)
      const observedAt = Date.now()
      return { success: true, connectionKey: remoteFixtureKey, sessions: [{
        name: 'r03-desk', currentCommand: remoteFixtureCommand, attached: 1, createdAt: 1000, observedAt,
        agentMetadata: metadata ? { name: 'r03-desk', command: remoteFixtureCommand, createdAt: 1000, observedAt,
          sessionId: '$1', windowId: '@1', paneId: '%1', order: ++remoteFixtureOrder } : null
      }] }
    })
    if (channel === 'pty:create') return originalHandle(channel, (event, options) => {
      if (!options.ssh) return handler(event, options)
      assert.equal(options.ssh.connectionId, remoteFixture.id)
      return { pid: remoteFixturePid, persistence: 'tmux', agentConnectionKey: remoteFixtureKey, agentOwnerOrder: 1 }
    })
    if (channel === 'ssh:session-resync') return originalHandle(channel, async () => ({ success: false }))
    return originalHandle(channel, handler)
  }
}

// R03.6 transport fixtures: direct SSH off and managed tmux on disposable profiles.
const offFixture = {
  id: 'r03-off-host', label: 'R03 direct SSH off', host: 'off.invalid',
  user: 'qa', port: 22, tmuxSocket: 'fixture', persistence: 'off', injectShellIntegration: false
}
const offFixtureKey = JSON.stringify([offFixture.id, offFixture.host, 22, offFixture.user, offFixture.tmuxSocket, ''])
const offFixturePid = 2147480001
if (phase === 'osc7501') {
  const originalHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, handler) => {
    if (channel === 'ssh:list') return originalHandle(channel, async () => [remoteFixture, offFixture])
    if (channel === 'ssh:sessions-list') return originalHandle(channel, async (_, id, force, metadata) => {
      if (id === offFixture.id) return { success: true, connectionKey: offFixtureKey, sessions: [] }
      assert.equal(id, remoteFixture.id)
      const observedAt = Date.now()
      return { success: true, connectionKey: remoteFixtureKey, sessions: [{
        name: 'r03-desk', currentCommand: remoteFixtureCommand, attached: 1, createdAt: 1000, observedAt,
        agentMetadata: metadata ? { name: 'r03-desk', command: remoteFixtureCommand, createdAt: 1000, observedAt,
          sessionId: '$1', windowId: '@1', paneId: '%1', order: ++remoteFixtureOrder } : null
      }] }
    })
    if (channel === 'pty:create') return originalHandle(channel, (event, options) => {
      if (!options.ssh) return handler(event, options)
      if (options.ssh.connectionId === offFixture.id) {
        return { pid: offFixturePid, persistence: 'off', agentConnectionKey: offFixtureKey, agentOwnerOrder: 7 }
      }
      assert.equal(options.ssh.connectionId, remoteFixture.id)
      return { pid: remoteFixturePid, persistence: 'tmux', agentConnectionKey: remoteFixtureKey, agentOwnerOrder: 1 }
    })
    if (channel === 'ssh:session-resync') return originalHandle(channel, async () => ({ success: false }))
    return originalHandle(channel, handler)
  }
}

let failed = false
function fail(error) {
  if (failed) return
  failed = true
  console.error('[eTty E2E]', error)
  app.exit(1)
}
const guard = setTimeout(() => fail(new Error('Scenario deadline exceeded')), phase === 'draft-warning' ? 140_000 : 80_000)
process.on('unhandledRejection', fail)
process.on('uncaughtException', fail)

const originalMessageBox = dialog.showMessageBox
let restorePrompts = 0
// Native OS dialog is outside the renderer. Only accept the real restore prompt
// on the second process; any other prompt is an unexpected test failure.
dialog.showMessageBox = async (win, options) => {
  if(phase.startsWith('draft-')){assert.equal(options.title,'Восстановление вкладок');return {response:1,checkboxChecked:false}}
  assert.equal(phase, 'restore', 'Unexpected native dialog')
  assert.equal(options.title, 'Восстановление вкладок')
  assert.equal(options.message, 'Восстановить 2 вкладок?')
  assert.equal(options.buttons[0], 'Восстановить')
  restorePrompts++
  return { response: 0, checkboxChecked: false }
}

const literal = JSON.stringify
const editor = '#editor-body .cm-content'
const tabs = '#tab-list .tab'
const modal = '.modal-overlay:not(.hidden) .confirm-dialog'
const conflict = '.conflict-dialog'
const q = selector => 'document.querySelector(' + literal(selector) + ')'

app.once('browser-window-created', (_, win) => {
  win.webContents.once('did-fail-load', (_, code, desc) => fail(new Error(code + ': ' + desc)))
  win.webContents.once('did-finish-load', async () => {
    const wc = win.webContents
    const evaluate = expression => wc.executeJavaScript(expression)
    async function until(expression, description, timeout = 10_000, interval = 40) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return
        await pause(interval)
      }
      throw new Error('Timed out: ' + description)
    }
    async function click(selector) {
      await until(q(selector) + '?.getClientRects().length > 0', 'visible ' + selector)
      await evaluate(q(selector) + '.click()')
    }
    async function button(container, label, element = 'button') {
      const find = 'Array.from(document.querySelectorAll(' + literal(container + ' ' + element) + ')).find(el => el.textContent.trim() === ' + literal(label) + ' && el.getClientRects().length > 0)'
      await until('!!(' + find + ')', 'button ' + label)
      await evaluate('(' + find + ').click()')
    }
    async function file(name) {
      const find = 'Array.from(document.querySelectorAll(".tree-node-row")).find(el => el.dataset.path === ' + literal(join(home, name + '.txt')) + ')'
      await until('!!(' + find + ')', 'file ' + name)
      await evaluate('(' + find + ').dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }))')
      await activeFile(name)
    }
    async function activeFile(name) {
      await until('document.querySelector(".editor-tab.active")?.dataset.path === ' + literal(join(home, name + '.txt')) + ' && !!' + q(editor), 'active file ' + name)
    }
    async function switchFile(name) {
      const find = 'Array.from(document.querySelectorAll(".editor-tab")).find(el => el.dataset.path === ' + literal(join(home, name + '.txt')) + ')'
      await until('!!(' + find + ')', 'existing editor tab ' + name)
      await evaluate('(' + find + ').click()')
      await activeFile(name)
    }
    async function content(expected) {
      await until(q(editor) + '?.textContent === ' + literal(expected), 'editor text ' + expected)
    }
    function disk(name) { return readFileSync(join(home, name + '.txt'), 'utf8') }
    async function shortcut(key) {
      const modifier = process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'
      await evaluate(q(editor) + '.dispatchEvent(new KeyboardEvent("keydown", {bubbles:true,cancelable:true,key:' + literal(key.toLowerCase()) + ',code:' + literal('Key' + key) + ',' + modifier + ':true}))')
    }
    async function replaceText(value) {
      win.focus()
      wc.focus()
      await until('(()=>{const el=' + q(editor) + ';if(!el)return false;el.focus();document.execCommand("selectAll");return document.getSelection()?.toString()===el.textContent})()', 'selected editor text')
      assert.equal(await evaluate('document.execCommand("insertText", false, ' + literal(value) + ')'), true)
      await content(value)
      await until('!!document.querySelector(".editor-tab.active.modified")', 'modified tab')
    }
    async function closeAllEditorTabs() {
      await evaluate('document.querySelector(".editor-tab.active").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 400, clientY: 100, button: 2 }))')
      await button('.context-menu', 'Закрыть все', '.context-menu-item')
      await until('!!' + q(modal) + '?.getClientRects().length', 'group close prompt')
    }
    async function dismissPrompt() {
      await button(modal, 'Отмена')
      await until('!' + q(modal), 'prompt dismissed')
    }
    async function selectTerminal(index) {
      await click(tabs + ':nth-child(' + (index + 1) + ')')
      await until('document.querySelectorAll(' + literal(tabs) + ')[' + index + ']?.classList.contains("active")', 'terminal ' + index + ' active')
    }
    try {
      await until('!!document.querySelector(".terminal-pane.active .xterm")', 'first terminal mounted')
      win.focus()
      if (phase === 'edit-and-close') {
        console.log('[eTty E2E] Group close: cancel and save both files')
        await file('A')
        await content('A original')
        await replaceText('A edited')
        await file('B')
        await replaceText('B edited')
        assert.equal(await evaluate('document.querySelectorAll(".editor-tab.modified").length'), 2, 'two dirty editors before close')
        await closeAllEditorTabs()
        await dismissPrompt()
        assert.equal(await evaluate('document.querySelectorAll(".editor-tab").length'), 2)
        assert.equal(disk('A'), 'A original')
        assert.equal(disk('B'), 'B original')
        await switchFile('A')
        await content('A edited')
        await switchFile('B')
        await content('B edited')
        await closeAllEditorTabs()
        await button(modal, 'Сохранить все')
        await until('document.querySelectorAll(".editor-tab").length === 0', 'all editors closed')
        assert.equal(disk('A'), 'A edited')
        assert.equal(disk('B'), 'B edited')

        console.log('[eTty E2E] External change: compare, cancel, overwrite')
        await file('conflict')
        await replaceText('my version')
        const path = join(home, 'conflict.txt')
        writeFileSync(path, 'external version')
        const future = new Date(Date.now() + 5000)
        utimesSync(path, future, future)
        await shortcut('S')
        await button(conflict, 'Показать diff')
        await until('document.querySelectorAll(".conflict-diff-panel .cm-content").length === 2', 'side-by-side diff')
        const diff = await evaluate('Array.from(document.querySelectorAll(".conflict-diff-panel .cm-content"), el => el.textContent)')
        assert.deepEqual(diff, ['my version', 'external version'])
        await button(conflict, 'Отменить')
        await until('!' + q(conflict), 'conflict cancelled')
        assert.equal(disk('conflict'), 'external version')
        await content('my version')
        await shortcut('S')
        await button(conflict, 'Перезаписать')
        await until('!document.querySelector(".conflict-dialog") && !document.querySelector(".editor-tab.active.modified")', 'explicit overwrite completed')
        assert.equal(disk('conflict'), 'my version')
        await click('.editor-tab.active .editor-tab-close')

        console.log('[eTty E2E] Two terminals: close window, cancel, continue and save')
        await file('first')
        await replaceText('first edited')
        await click('#tab-add')
        await until('document.querySelectorAll(' + literal(tabs) + ').length === 2 && document.querySelectorAll(' + literal(tabs) + ')[1].classList.contains("active")', 'second terminal added')
        await file('second')
        await content('second original')
        win.close()
        await until('!!' + q(modal) + '?.getClientRects().length', 'native window close confirmation')
        await dismissPrompt()
        assert.equal(win.isDestroyed(), false)
        assert.equal(disk('first'), 'first original')
        await selectTerminal(0)
        await activeFile('first')
        await content('first edited')
        await replaceText('first edited after cancel')
        await selectTerminal(1)
        await activeFile('second')
        await content('second original')
        const closed = new Promise(resolve => win.once('closed', resolve))
        win.close()
        await button(modal, 'Сохранить все')
        // Keep the guard alive: the process must exit via the real close flow.
        await closed
        assert.equal(disk('first'), 'first edited after cancel')
        console.log('[eTty E2E] graceful close and save OK')
        clearTimeout(guard)
      } else if (phase === 'agent-center') {
        // Synthetic traffic only. GUI assertions are restricted to sessions UI,
        // tabs and counts. The title marker must never appear in the agent history.
        await click('#tab-add')
        await until('document.querySelectorAll(' + literal(tabs) + ').length === 2', 'two terminal tabs')
        const marker = 'R03_SYNTHETIC_TITLE'
        const textMarker = 'R03_SYNTHETIC_OUTPUT'
        if (process.platform !== 'win32') {
          const fixture=join(home,'codex')
          // Compile a harmless test executable; copying signed /bin/sleep is killed on macOS.
          execFileSync('cc',['-x','c','-','-o',fixture],{input:'#include <unistd.h>\nint main(void){sleep(10);return 0;}\n'})
          const quoted="'"+fixture.replace(/'/g,"'\\''")+"'"
          const command = "printf '\\033]2;" + marker + "'; sleep 0.1; printf '\\007'; "+quoted+"\r"
          await evaluate("window.electronAPI.ptyWrite(window.__tabBar.tabs[0].pid," + literal(command) + ")")
          const fixture2=join(home,'claude')
          execFileSync('cc',['-x','c','-','-o',fixture2],{input:'#include <unistd.h>\nint main(void){sleep(10);return 0;}\n'})
          const quote2="'"+fixture2.replace(/'/g,"'\\''")+"'"
          await evaluate("window.electronAPI.ptyWrite(window.__tabBar.tabs[1].pid," + literal("printf '%s\\n' '"+textMarker+" Codex Claude permission'; "+quote2+"\r") + ")")
        }
        await click('#btn-rail-sessions')
        await until('document.querySelectorAll(".sessions-dialog .session-row").length === 2', 'both sessions listed')
        assert.equal(await evaluate('document.querySelector(".sessions-dialog").textContent.includes('+literal(textMarker)+')'),false)
        assert.equal(await evaluate('document.querySelector(".sessions-dialog").textContent.includes('+literal(marker)+')'),false)
        if (process.platform !== 'win32') {
          await pause(1500)
          const processNames = await evaluate('window.electronAPI.ptyAgentProcesses(window.__tabBar.tabs.map(({pid,tabId})=>({pid,tabId}))).then(r=>r.map(x=>x.command))')
          console.log('[eTty E2E] synthetic foreground metadata:', JSON.stringify(processNames))
          await until('document.querySelector(".sessions-dialog").textContent.includes("Агент: Codex")','foreground identity via real PTY',6000)
          await until('document.querySelector(".sessions-dialog").textContent.includes("Агент: Claude Code")','second independent foreground identity',6000)
          assert.equal(await evaluate('document.querySelectorAll(".tab-agent-observation").length'),2)
          assert.equal(await evaluate('document.querySelector(".sessions-dialog").textContent.includes("Статус неизвестен")'),true)
        }
        await button('.sessions-filters','Внимание 0')
        await until('document.querySelectorAll(".sessions-dialog .session-row").length === 0','no false attention')
        await button('.sessions-filters','Все 2')
        await until('document.querySelectorAll(".sessions-dialog .session-row").length === 2','all restored')
        // Resize the synthetic window only, inspect geometry of the dialog, not terminal contents.
        const originalBounds=win.getBounds()
        win.setSize(760,600)
        await pause(150)
        assert.equal(await evaluate('(()=>{const d=document.querySelector(".sessions-dialog");return d.scrollWidth<=d.clientWidth+2})()'),true)
        win.setBounds(originalBounds)
        await evaluate('document.querySelector(".sessions-search").focus()')
        await pause(2200)
        assert.equal(await evaluate('document.activeElement.classList.contains("sessions-search")'),true)
        const firstTabId=await evaluate('window.__tabBar.tabs[0].tabId')
        await evaluate('Array.from(document.querySelectorAll(".sessions-dialog .session-row button")).find(b=>b.dataset.sessionId==="tab:"+'.concat(literal(firstTabId),').click()'))
        await until('window.__tabBar.getActive()?.tabId === '+literal(firstTabId),'resume existing tab')
        assert.equal(await evaluate('window.__tabBar.tabs.length'),2)
        if (process.platform !== 'win32') {
          await pause(10000) // synthetic processes naturally exit, not a real agent
          await click('#btn-rail-sessions')
          await until('!document.querySelector(".sessions-dialog .sessions-list").textContent.includes("Агент: Codex")&&!document.querySelector(".sessions-dialog .sessions-list").textContent.includes("Агент: Claude Code")','identity removed after fixture exits',6000)
          await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
        }
        // Open a discovered fake remote session through the real dialog and
        // verify the real renderer badge, row and history after refresh.
        const openRemote = async () => {
          await click('#btn-rail-sessions')
          await until('!!document.querySelector(".sessions-tools select option[value=r03-test-host]")', 'synthetic SSH host')
          await evaluate('document.querySelector(".sessions-tools select").value="r03-test-host"')
          await button('.sessions-tools', 'Найти сессии tmux')
          await until('document.querySelector(".sessions-hint").textContent.includes("обновлён")','remote metadata fetched')
        }
        await openRemote()
        const remoteRow = 'Array.from(document.querySelectorAll(".sessions-dialog .session-row")).find(r=>r.textContent.includes("r03-desk"))'
        await until('!!('+remoteRow+')','discovered remote row')
        await evaluate('('+remoteRow+').querySelector("button").click()')
        await until('window.__tabBar.tabs.some(t=>t.pid==='+remoteFixturePid+')','synthetic remote tab connected')
        await openRemote()
        const badge = 'window.__tabBar.tabs.find(t=>t.pid==='+remoteFixturePid+')?.element.querySelector(".tab-agent-observation")'
        await until(badge+'?.title.startsWith("codex")','remote Codex badge')
        remoteFixtureCommand = 'claude'
        await button('.sessions-tools', 'Найти сессии tmux')
        await until(badge+'?.title.startsWith("claude")','remote Claude badge')
        await until('('+remoteRow+')?.textContent.includes("Агент: Claude Code")','remote row updated to Claude')
        remoteFixtureCommand = 'bash'
        await button('.sessions-tools', 'Найти сессии tmux')
        await until('!('+badge+') && ('+remoteRow+')?.textContent.includes("Агент не определён")','shell clears badge and row')
        assert.match(await evaluate('document.querySelector(".sessions-history-list").textContent'), /claude.*Неактивен/)
        await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
        const closed=new Promise(resolve=>win.once('closed',resolve))
        win.close()
        await closed
        clearTimeout(guard)
        console.log('[eTty E2E] remote refresh row/badge/history Codex → Claude → Bash OK')
        console.log('[eTty E2E] R03: two sessions, synthetic background title/output, filters, focus, existing-tab navigation')
      } else if (phase === 'osc7501') {
        if (process.platform === 'win32') throw new Error('R03.6 synthetic PTY scenario requires POSIX')
        const sendPty = (pid, data) => wc.send('pty:data', { pid, data })
        const rowExpr = id => 'Array.from(document.querySelectorAll(".sessions-dialog .session-row")).find(r=>r.querySelector("button")?.dataset.sessionId==="tab:"+' + literal(id) + ')'
        const rowText = id => '(' + rowExpr(id) + '?.textContent||"")'
        const ctlA = join(home, 'osc-a.ctl')
        const ctlB = join(home, 'osc-b.ctl')
        writeFileSync(ctlA, '')
        writeFileSync(ctlB, '')
        const codexPath = join(home, 'codex')
        const claudePath = join(home, 'claude')
        execFileSync('cc', ['-x', 'c', '-', '-o', codexPath], { input: REPORT_FIXTURE_C })
        execFileSync('cc', ['-x', 'c', '-', '-o', claudePath], { input: REPORT_FIXTURE_C })
        const quote = p => "'" + p.replace(/'/g, "'\\''") + "'"
        await click('#tab-add')
        await until('document.querySelectorAll(' + literal(tabs) + ').length === 2', 'two terminal tabs')
        const tabInfo = await evaluate('window.__tabBar.tabs.map(t=>({tabId:t.tabId,pid:t.pid}))')
        const [tabA, tabB] = tabInfo.map(t => t.tabId)
        const [pidA, pidB] = tabInfo.map(t => t.pid)
        await evaluate('window.electronAPI.ptyWrite(' + literal(pidA) + ',' + literal(quote(codexPath) + ' ' + quote(ctlA) + ' codex\r') + ')')
        await evaluate('window.electronAPI.ptyWrite(' + literal(pidB) + ',' + literal(quote(claudePath) + ' ' + quote(ctlB) + ' claude\r') + ')')
        await click('#btn-rail-sessions')
        await until('document.querySelectorAll(".sessions-dialog .session-row").length === 2', 'both synthetic sessions listed')
        await until(rowText(tabA) + '.includes("Агент: Codex")', 'A foreground Codex identity', 8000)
        await until(rowText(tabB) + '.includes("Агент: Claude Code")', 'B foreground Claude identity', 8000)
        // A is background: report working, then blocked/question; B foreign app must be rejected.
        writeFileSync(ctlA, 'w')
        await until(rowText(tabA) + '.includes("Работает") && ' + rowText(tabA) + '.includes("OSC 7501")', 'A working via OSC 7501', 5000)
        writeFileSync(ctlB, 'f')
        await pause(450)
        assert.equal(await evaluate(rowText(tabB) + '.includes("Агент: Claude Code")'), true)
        assert.equal(await evaluate(rowText(tabB) + '.includes("Ожидает ответа") || ' + rowText(tabB) + '.includes("OSC 7501")'), false)
        writeFileSync(ctlB, 'w')
        await until(rowText(tabB) + '.includes("Работает") && ' + rowText(tabB) + '.includes("OSC 7501")', 'B working own app', 5000)
        writeFileSync(ctlA, 'b')
        await until(rowText(tabA) + '.includes("Ожидает ответа") && ' + rowText(tabA) + '.includes("OSC 7501")', 'A blocked question', 5000)
        await until('Array.from(document.querySelectorAll(".sessions-filters button")).some(b=>b.textContent.trim()==="Внимание 1")', 'only A waits')
        await button('.sessions-filters', 'Внимание 1')
        await until('document.querySelectorAll(".sessions-dialog .session-row").length===1 && ' + rowText(tabA) + '.includes("Ожидает ответа")', 'attention filter shows A only')
        await button('.sessions-filters', 'Все 2')
        const historyCount = await evaluate('document.querySelectorAll(".session-history-item").length')
        await pause(2400)
        assert.equal(await evaluate('document.querySelectorAll(".session-history-item").length'), historyCount, 'redraw does not duplicate history')
        await evaluate('(' + rowExpr(tabA) + ').querySelector("button").click()')
        await until('window.__tabBar.getActive()?.tabId === ' + literal(tabA), 'switch to A existing tab')
        assert.equal(await evaluate('window.__tabBar.tabs.length'), 2)
        await click('#btn-rail-sessions')
        await until(rowText(tabA) + '.includes("Ожидает ответа")', 'A still waiting after switch')
        writeFileSync(ctlA, 'd')
        await until(rowText(tabA) + '.includes("Результат готов")', 'A done', 5000)
        await until('Array.from(document.querySelectorAll(".sessions-filters button")).some(b=>b.textContent.trim()==="Внимание 0")', 'attention counter cleared')
        await until('Array.from(document.querySelectorAll(".sessions-filters button")).some(b=>b.textContent.trim()==="Готовы 1")', 'done in finished group')
        writeFileSync(ctlA, 'c')
        await until(rowText(tabA) + '.includes("Статус неизвестен") && !' + rowText(tabA) + '.includes("OSC 7501")', 'A clear')
        writeFileSync(ctlA, 'e')
        await until(rowText(tabA) + '.includes("Агент не определён")', 'A exited identity removed', 6000)
        assert.equal(await evaluate(rowText(tabB) + '.includes("Агент: Claude Code") && ' + rowText(tabB) + '.includes("Работает")'), true)
        assert.equal(await evaluate('window.__tabBar.tabs.length'), 2)
        const historyText = await evaluate('document.querySelector(".sessions-history-list").textContent')
        assert.match(historyText, /Работает/)
        assert.match(historyText, /Ожидает ответа/)
        assert.match(historyText, /Результат готов/)
        assert.match(historyText, /OSC 7501/)
        writeFileSync(ctlB, 'e')
        await until(rowText(tabB) + '.includes("Агент не определён")', 'B exited', 6000)
        await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
        // Raw-mode handshake fixture in its own real PTY: reply constant before DA1 and no echo reply.
        const resultFile = join(home, 'osc7501-result.txt')
        if (existsSync(resultFile)) rmSync(resultFile)
        await click('#tab-add')
        await until('document.querySelectorAll(' + literal(tabs) + ').length === 3', 'third tab for handshake')
        const handPid = await evaluate('window.__tabBar.getActive().pid')
        const nodeBin = process.env.ETTY_E2E_NODE || 'node'
        const handshakeScript = join(root, 'scripts', 'fixtures', 'osc7501.cjs')
        await evaluate('window.electronAPI.ptyWrite(' + literal(handPid) + ',' + literal(quote(nodeBin) + ' ' + quote(handshakeScript) + ' --result ' + quote(resultFile) + ' --echo\r') + ')')
        {
          const deadline = Date.now() + 8000
          while (Date.now() < deadline && !existsSync(resultFile)) await pause(50)
          assert.equal(existsSync(resultFile), true, 'handshake result file')
          assert.equal(readFileSync(resultFile, 'utf8'), '0', 'reply matched before DA1 and echo produced no second reply')
        }
        // Direct SSH off fixture: self-report label, no waiting queue, removal on disconnect.
        await evaluate('window.__eventBus.emit("ssh.connect",{connectionId:"r03-off-host",persistence:"off"})')
        await until('window.__tabBar.tabs.some(t=>t.pid===' + offFixturePid + ')', 'direct SSH off tab connected')
        await pause(80)
        sendPty(offFixturePid, oscReport('state=blocked:kind=question:app=codex', BEL))
        await click('#btn-rail-sessions')
        const offTabId = await evaluate('window.__tabBar.tabs.find(t=>t.pid===' + offFixturePid + ').tabId')
        await until(rowText(offTabId) + '.includes("Агент: Codex") && ' + rowText(offTabId) + '.includes("Ожидает ответа") && ' + rowText(offTabId) + '.includes("OSC 7501") && ' + rowText(offTabId) + '.includes("со слов CLI")', 'direct SSH self-report row', 6000)
        await until('Array.from(document.querySelectorAll(".sessions-filters button")).some(b=>b.textContent.trim()==="Внимание 0")', 'direct SSH self-report not queued')
        const offBadge = 'window.__tabBar.tabs.find(t=>t.pid===' + offFixturePid + ')?.element.querySelector(".tab-agent-observation")'
        await until(offBadge + '?.title.includes("со слов CLI")', 'direct SSH badge marker')
        wc.send('pty:exit', { pid: offFixturePid, exitCode: 1, signal: 0 })
        await until('window.__tabBar.tabs.find(t=>t.tabId===' + literal(offTabId) + ')?.pid == null', 'direct SSH off detached')
        await until('!(' + rowText(offTabId) + '.includes("Ожидает ответа")) && !' + rowText(offTabId) + '.includes("OSC 7501")', 'direct SSH state removed on disconnect')
        await until('!(' + offBadge + ')', 'direct SSH badge removed')
        sendPty(offFixturePid, oscReport('state=blocked:kind=question:app=codex', BEL))
        await pause(250)
        assert.equal(await evaluate(rowText(offTabId) + '.includes("Ожидает ответа") || ' + rowText(offTabId) + '.includes("OSC 7501")'), false)
        assert.equal(await evaluate('!!(' + offBadge + ')'), false)
        await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
        // Managed tmux fixture: fake OSC 7501 report is ignored; refresh Bash keeps old path.
        const openRemote = async () => {
          await click('#btn-rail-sessions')
          await until('!!document.querySelector(".sessions-tools select option[value=r03-test-host]")', 'synthetic SSH host')
          await evaluate('document.querySelector(".sessions-tools select").value="r03-test-host"')
          await button('.sessions-tools', 'Найти сессии tmux')
          await until('document.querySelector(".sessions-hint").textContent.includes("обновлён")', 'remote metadata fetched')
        }
        remoteFixtureCommand = 'codex'
        await openRemote()
        const tmuxRow = 'Array.from(document.querySelectorAll(".sessions-dialog .session-row")).find(r=>r.textContent.includes("r03-desk"))'
        await until('!!(' + tmuxRow + ')', 'discovered tmux row')
        await evaluate('(' + tmuxRow + ').querySelector("button").click()')
        await until('window.__tabBar.tabs.some(t=>t.pid===' + remoteFixturePid + ')', 'synthetic tmux tab connected')
        await openRemote()
        const tmuxBadge = 'window.__tabBar.tabs.find(t=>t.pid===' + remoteFixturePid + ')?.element.querySelector(".tab-agent-observation")'
        await until(tmuxBadge + '?.title.startsWith("codex")', 'tmux Codex badge')
        const tmuxHistory = await evaluate('document.querySelectorAll(".session-history-item").length')
        sendPty(remoteFixturePid, oscReport('state=blocked:kind=question:app=codex', BEL))
        await pause(400)
        assert.equal(await evaluate('document.querySelectorAll(".session-history-item").length'), tmuxHistory)
        assert.equal(await evaluate('(' + tmuxRow + ').textContent.includes("Ожидает ответа") || (' + tmuxRow + ').textContent.includes("OSC 7501")'), false)
        assert.equal(await evaluate('!!(' + tmuxBadge + ') && ' + tmuxBadge + '.title.includes("OSC 7501")'), false)
        remoteFixtureCommand = 'bash'
        await button('.sessions-tools', 'Найти сессии tmux')
        await until('!(' + tmuxBadge + ') && (' + tmuxRow + ')?.textContent.includes("Агент не определён")', 'tmux refresh Bash clears badge and row')
        const topHistory = await evaluate('document.querySelector(".session-history-item")?.textContent || ""')
        assert.match(topHistory, /Неактивен/)
        assert.equal(topHistory.includes('OSC 7501'), false)
        const closed = new Promise(resolve => win.once('closed', resolve))
        win.close()
        await closed
        clearTimeout(guard)
        console.log('[eTty E2E] R03.6: OSC 7501 handshake, A/B phases, attention, history, SSH off label, tmux isolation OK')
      } else if(phase.startsWith('draft-')){
        const dialogSelector='.modal-overlay:not(.hidden) .modal'
        if(phase==='draft-capture'){
          await click('#btn-settings');await button('.settings-nav','Восстановление черновиков')
          await until(q('[data-draft-kind="local"]')+' && !'+q('[data-draft-kind="local"]')+'.disabled','local consent ready')
          assert.equal(await evaluate(q('[data-draft-kind="ssh"]')+'.checked'),false)
          await click('[data-draft-kind="local"]')
          await until(q('[data-draft-kind="local"]')+'.checked && !'+q('[data-draft-kind="local"]')+'.disabled','local consent saved')
          assert.equal(await evaluate(q('[data-draft-kind="ssh"]')+'.checked'),false)
          await click('.settings-close-btn')
          for(const name of ['draftgroup1','draftgroup2']){
            await file(name);await replaceText(name+' edited');await until(q('.editor-draft-status')+'?.textContent.startsWith("Черновик сохранён")','group draft confirmed')
          }
          await closeAllEditorTabs();await dismissPrompt()
          assert.equal((await evaluate('window.electronAPI.draftList()')).items.length,2)
          assert.equal(disk('draftgroup1'),'draftgroup1 original');assert.equal(disk('draftgroup2'),'draftgroup2 original')
          await closeAllEditorTabs();await button(modal,'Сохранить все')
          await until('document.querySelectorAll(".editor-tab").length===0','group saved')
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===0})()','group drafts cleared')
          assert.equal(disk('draftgroup1'),'draftgroup1 edited');assert.equal(disk('draftgroup2'),'draftgroup2 edited')
          await file('draft');await replaceText('draft edited')
          await until(q('.editor-draft-status')+'?.textContent.startsWith("Черновик сохранён")','confirmed draft')
          assert.equal(disk('draft'),'draft original')
          writeFileSync(join(profile,phase+'.checkpoint'),'confirmed')
          process.kill(process.pid,'SIGKILL')
        }else if(phase==='draft-recover'||phase==='draft-recover-save'){
          await until('!!'+q('.draft-notice'),'startup draft offer')
          if(phase==='draft-recover'){
            await button('.draft-notice','Позже')
            await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:"k",code:"KeyK",'+(process.platform==='darwin'?'metaKey':'ctrlKey')+':true}))')
            const find='Array.from(document.querySelectorAll("*")).find(el=>el.childElementCount===0 && el.textContent.trim()==="Восстановить черновики"&&el.getClientRects().length)'
            await until('!!('+find+')','draft palette command')
            await evaluate('('+find+').click()')
          }else await button('.draft-notice','Посмотреть')
          await until('!!'+q('.draft-row button'),'draft row')
          await click('.draft-row button')
          await until(q('.draft-preview')+'?.value==="draft edited"','draft preview')
          await button(dialogSelector,'Сравнить / восстановить')
          await until('document.querySelectorAll(".draft-preview").length===2','draft compare')
          if(phase==='draft-recover-save'){
            assert.equal(await evaluate(q('.draft-preview')+'.value'),'external change')
            await button(dialogSelector,'Назад')
            await until(q('.draft-preview')+'?.value==="draft edited"','cancel comparison')
            assert.equal(disk('draft'),'external change')
            await button(dialogSelector,'Сравнить / восстановить')
            await until('document.querySelectorAll(".draft-preview").length===2','renewed comparison')
          }
          await button(dialogSelector,'Применить в редакторе')
          await content('draft edited')
          await until('!!document.querySelector(".editor-tab.active.modified")','restored editor remains dirty')
          if(phase==='draft-recover'){
            assert.equal(disk('draft'),'draft original')
            writeFileSync(join(profile,phase+'.checkpoint'),'confirmed')
            process.kill(process.pid,'SIGKILL')
          }else{
            assert.equal(disk('draft'),'external change')
            const originalStat=statSync(join(home,'draft.txt'))
            writeFileSync(join(home,'draft.txt'),'external after recovery')
            utimesSync(join(home,'draft.txt'),originalStat.atime,originalStat.mtime)
            await shortcut('S')
            await button(conflict,'Отменить')
            assert.equal(disk('draft'),'external after recovery')
            await shortcut('S')
            await button(conflict,'Перезаписать')
            await until('!document.querySelector(".editor-tab.active.modified")','draft saved')
            assert.equal(disk('draft'),'draft edited')
            await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===0})()','draft cleared after save')
            const closed=new Promise(resolve=>win.once('closed',resolve));win.close();await closed;clearTimeout(guard)
          }
        }else if(phase==='draft-security'){
          await click('#btn-settings');await button('.settings-nav','Восстановление черновиков')
          const local=q('[data-draft-kind="local"]'),ssh=q('[data-draft-kind="ssh"]')
          await until(local+'?.checked && !'+local+'.disabled','local persisted')
          await click('[data-draft-kind="local"]');await until('!'+local+'.checked && !'+local+'.disabled','local disabled')
          await click('[data-draft-kind="ssh"]');await until(ssh+'.checked && !'+ssh+'.disabled','ssh enabled alone')
          assert.equal(await evaluate(local+'.checked'),false)
          await click('[data-draft-kind="local"]');await until(local+'.checked && !'+local+'.disabled','local enabled')
          await until(q('[data-draft-status]')+'?.textContent.includes("недоступна")','backend unavailable')
          await click('[data-draft-kind="ssh"]');await until('!'+ssh+'.checked && !'+ssh+'.disabled','ssh disabled independently')
          await click('.settings-close-btn');await file('security');await replaceText('security edited')
          await until(q('.editor-draft-status')+'?.textContent.includes("не обновлён")','draft error visible')
          await shortcut('S');await until('!document.querySelector(".editor-tab.active.modified")','manual save still works')
          assert.equal(disk('security'),'security edited');assert.equal((await evaluate('window.electronAPI.draftList()')).items.length,0)
          const closed=new Promise(resolve=>win.once('closed',resolve));win.close();await closed;clearTimeout(guard)
        }else if(phase==='draft-warning'){
          await until(q('.draft-notice')+'?.textContent.includes("Истекает срок 201")','201 late retention warnings visible')
          // Slow poll: draftList serializes 201 decryptions behind 201 warning
          // writes; hammering it every 40ms starves the queue on Windows.
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===201&&r.items.every(item=>item.warningShownAt>0)})()','all 201 warnings acknowledged',100_000,1000)
          await button('.draft-notice','Посмотреть');await click('.draft-row button')
          await until(q('.draft-preview')+'?.value==="warning sample"','missing file draft preview')
          await button(dialogSelector,'Сравнить / восстановить')
          assert.equal(existsSync(join(home,'missing-warning.txt')),false)
          await button(dialogSelector, 'Назад')
          await until('document.querySelectorAll(".draft-row input[type=checkbox]").length===201','all 201 copies listed')
          await evaluate('document.querySelectorAll(".draft-row input[type=checkbox]").forEach(el=>el.click())')
          await button(dialogSelector, 'Удалить выбранные')
          await button(dialogSelector, 'Удалить')
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===0})()','explicit deletion of all 201 copies',30_000,1000)
          await button(dialogSelector,'Позже')
          const closed=new Promise(resolve=>win.once('closed',resolve));win.close();await closed;clearTimeout(guard)
        }else if(phase==='draft-discard'){
          await click('#btn-settings');await button('.settings-nav','Восстановление черновиков')
          await until(q('[data-draft-kind="local"]')+' && !'+q('[data-draft-kind="local"]')+'.disabled','consent ready')
          await click('[data-draft-kind="local"]');await until(q('[data-draft-kind="local"]')+'.checked && !'+q('[data-draft-kind="local"]')+'.disabled','local consent saved')
          await click('.settings-close-btn');await file('discard');await replaceText('discard edited')
          await until(q('.editor-draft-status')+'?.textContent.startsWith("Черновик сохранён")','discard draft confirmed')
          win.close();await until('!!'+q(modal),'close prompt');await dismissPrompt()
          assert.equal((await evaluate('window.electronAPI.draftList()')).items.length,1);assert.equal(disk('discard'),'discard original')
          const closed=new Promise(resolve=>win.once('closed',resolve));win.close();await until('!!'+q(modal),'close prompt again');await button(modal,'Закрыть без сохранения');await closed;clearTimeout(guard)
        }else{
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===0})()','draft absent after save')
          assert.equal(disk('draft'),'draft edited');assert.equal(await evaluate('!!document.querySelector(".draft-notice")'),false)
          const closed=new Promise(resolve=>win.once('closed',resolve));win.close();await closed;clearTimeout(guard)
        }
      } else {
        console.log('[eTty E2E] Restore both terminals and their own editor state')
        await until('document.querySelectorAll(' + literal(tabs) + ').length === 2', 'two restored terminals')
        assert.equal(restorePrompts, 1)
        await until('document.querySelectorAll(' + literal(tabs) + ')[1].classList.contains("active")', 'saved active terminal')
        await activeFile('second')
        await content('second original')
        await selectTerminal(0)
        await activeFile('first')
        await content('first edited after cancel')
        dialog.showMessageBox = originalMessageBox
        const closed = new Promise(resolve => win.once('closed', resolve))
        win.close()
        await closed
        clearTimeout(guard)
        console.log('[eTty E2E] restored and closed normally')
      }
    } catch (error) { fail(error) }
  })
})
require(join(root, 'out/main/index.js'))
