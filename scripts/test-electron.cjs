const { app, dialog, safeStorage } = require('electron')
const { randomBytes,createCipheriv,createDecipheriv } = require('node:crypto')
const assert = require('node:assert/strict')
const { mkdirSync, readFileSync, writeFileSync, utimesSync, statSync,existsSync } = require('node:fs')
const { join } = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')

const root = process.env.ETTY_E2E_ROOT
const profile = process.env.ETTY_E2E_PROFILE
const home = process.env.HOME
const phase = process.env.ETTY_E2E_PHASE
if (!root || !profile || !home || !['edit-and-close', 'restore','draft-capture','draft-recover','draft-recover-save','draft-verify','draft-security','draft-warning','draft-discard'].includes(phase)) {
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
    async function until(expression, description, timeout = 10_000) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if (await evaluate(expression)) return
        await pause(40)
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
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===201&&r.items.every(item=>item.warningShownAt>0)})()','all 201 warnings acknowledged',100_000)
          await button('.draft-notice','Посмотреть');await click('.draft-row button')
          await until(q('.draft-preview')+'?.value==="warning sample"','missing file draft preview')
          await button(dialogSelector,'Сравнить / восстановить')
          assert.equal(existsSync(join(home,'missing-warning.txt')),false)
          await button(dialogSelector, 'Назад')
          await until('document.querySelectorAll(".draft-row input[type=checkbox]").length===201','all 201 copies listed')
          await evaluate('document.querySelectorAll(".draft-row input[type=checkbox]").forEach(el=>el.click())')
          await button(dialogSelector, 'Удалить выбранные')
          await button(dialogSelector, 'Удалить')
          await until('(async()=>{const r=await window.electronAPI.draftList();return r.ok&&r.items.length===0})()','explicit deletion of all 201 copies',30_000)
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
