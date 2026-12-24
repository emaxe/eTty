import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync,readdirSync,statSync,utimesSync } from 'node:fs'

const require = createRequire(import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'etty-e2e-')))
const profile = join(sandbox, 'profile')
const home = join(sandbox, 'files')
const temp = join(sandbox, 'temp')
try {
  for (const path of [profile, home, temp]) mkdirSync(path)
  for (const name of ['A', 'B', 'conflict', 'first', 'second']) {
    writeFileSync(join(home, name + '.txt'), name + ' original')
  }

  if (!process.argv.includes('--agent-only') && !process.argv.includes('--osc-only')) {
  for (const phase of ['edit-and-close', 'restore']) {
    console.log('[eTty E2E] Launch:', phase)
    const env = {
      ...process.env, ETTY_E2E_ROOT: root, ETTY_E2E_PROFILE: profile, ETTY_E2E_PHASE: phase,
      HOME: home, USERPROFILE: home, ZDOTDIR: home, TMPDIR: temp, TEMP: temp, TMP: temp,
      XDG_CONFIG_HOME: join(profile, 'config'), XDG_CACHE_HOME: join(profile, 'cache'),
      XDG_DATA_HOME: join(profile, 'data')
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    delete env.ETTY_SMOKE_PROFILE
    delete env.ETTY_SMOKE_ROOT
    const result = spawnSync(require('electron'), [join(root, 'scripts', 'test-electron.cjs')], {
      cwd: root, env, stdio: 'inherit', timeout: 90_000, killSignal: 'SIGKILL', shell: false
    })
    if (result.error) throw result.error
    assert.equal(result.signal, null, 'Electron was killed by a signal')
    assert.equal(result.status, 0, 'Electron did not exit normally')
    if (phase === 'edit-and-close') {
      assert.equal(readFileSync(join(home, 'A.txt'), 'utf8'), 'A edited')
      assert.equal(readFileSync(join(home, 'B.txt'), 'utf8'), 'B edited')
      assert.equal(readFileSync(join(home, 'conflict.txt'), 'utf8'), 'my version')
      assert.equal(readFileSync(join(home, 'first.txt'), 'utf8'), 'first edited after cancel')
      const saved = JSON.parse(readFileSync(join(profile, 'tabs-state.json'), 'utf8'))
      assert.equal(saved.tabs.length, 2, 'Both terminals must be persisted on graceful close')
      assert.equal(saved.tabs.filter(tab => tab.isActive).length, 1)
      assert.equal(saved.tabs[1].isActive, true)
    }
  }
  const draftProfile=join(sandbox,'draft-profile')
  mkdirSync(draftProfile)
  const draftKey=randomBytes(32).toString('base64')
  const draftFile=join(home,'draft.txt')
  writeFileSync(draftFile,'draft original')
  writeFileSync(join(home,'security.txt'),'security original')
  for(const name of ['draftgroup1','draftgroup2','discard'])writeFileSync(join(home,name+'.txt'),name+' original')
  for(const phase of ['draft-capture','draft-recover','draft-recover-save','draft-verify','draft-security','draft-warning','draft-discard']){
    console.log('[eTty E2E] Launch:',phase)
    const env={...process.env,ETTY_E2E_ROOT:root,ETTY_E2E_PROFILE:draftProfile,ETTY_E2E_PHASE:phase,ETTY_E2E_DRAFT_KEY:draftKey,
      HOME:home,USERPROFILE:home,ZDOTDIR:home,TMPDIR:temp,TEMP:temp,TMP:temp,
      XDG_CONFIG_HOME:join(draftProfile,'config'),XDG_CACHE_HOME:join(draftProfile,'cache'),XDG_DATA_HOME:join(draftProfile,'data')}
    delete env.ELECTRON_RUN_AS_NODE;delete env.ELECTRON_RENDERER_URL
    const result=spawnSync(require('electron'),[join(root,'scripts','test-electron.cjs')],{cwd:root,env,stdio:'inherit',timeout:phase==='draft-warning'?150000:90000,killSignal:'SIGKILL',shell:false})
    if(result.error)throw result.error
    const records=join(draftProfile,'eTty','drafts','records')
    if(['draft-capture','draft-recover'].includes(phase)){
      if (process.platform === 'win32') {
        // Node on Windows emulates SIGKILL via TerminateProcess: status 1, no signal.
        assert.notEqual(result.status, 0, 'expected own process crash')
        assert.equal(result.signal, null, 'expected own process crash')
      } else {
        assert.equal(result.signal,'SIGKILL','expected own process crash')
      }
      assert.ok(existsSync(join(draftProfile,phase+'.checkpoint')),'crash occurred before confirmation')
      assert.equal(readdirSync(records).filter(f=>f.endsWith('.draft')).length,1)
      assert.equal(readFileSync(draftFile,'utf8'),'draft original')
      if(phase==='draft-recover'){
        const st=statSync(draftFile)
        writeFileSync(draftFile,'external change')
        utimesSync(draftFile,st.atime,st.mtime)
      }
    }else{
      assert.equal(result.status,0);assert.equal(result.signal,null)
      assert.equal(readFileSync(draftFile,'utf8'),'draft edited')
      assert.equal(readdirSync(records).filter(f=>f.endsWith('.draft')).length,0)
      if(phase==='draft-security')assert.equal(readFileSync(join(home,'security.txt'),'utf8'),'security edited')
      if(phase==='draft-warning')assert.equal(existsSync(join(home,'missing-warning.txt')),false)
      if(phase==='draft-discard')assert.equal(readFileSync(join(home,'discard.txt'),'utf8'),'discard original')
    }
  }
  }
  // R03: separate disposable profile; no real agent sessions or terminal-screen reads.
  if (!process.argv.includes('--osc-only')) {
  const agentProfile = join(sandbox, 'agent-profile')
  mkdirSync(agentProfile)
  console.log('[eTty E2E] Launch: agent-center')
  const agentEnv={...process.env,ETTY_E2E_ROOT:root,ETTY_E2E_PROFILE:agentProfile,ETTY_E2E_PHASE:'agent-center',
    HOME:home,USERPROFILE:home,ZDOTDIR:home,TMPDIR:temp,TEMP:temp,TMP:temp,
    XDG_CONFIG_HOME:join(agentProfile,'config'),XDG_CACHE_HOME:join(agentProfile,'cache'),XDG_DATA_HOME:join(agentProfile,'data')}
  delete agentEnv.ELECTRON_RUN_AS_NODE;delete agentEnv.ELECTRON_RENDERER_URL
  const agentResult=spawnSync(require('electron'),[join(root,'scripts','test-electron.cjs')],{cwd:root,env:agentEnv,stdio:'inherit',timeout:90000,killSignal:'SIGKILL',shell:false})
  if(agentResult.error)throw agentResult.error
  assert.equal(agentResult.status,0);assert.equal(agentResult.signal,null)
  }
  // R03.6: OSC 7501 synthetic fixtures in a fresh disposable profile (POSIX-only PTY fixture).
  if (process.platform === 'win32') {
    console.log('[eTty E2E] SKIP: R03.6 synthetic PTY scenario requires POSIX')
  } else {
    const oscProfile = join(sandbox, 'osc-profile')
    mkdirSync(oscProfile)
    console.log('[eTty E2E] Launch: osc7501')
    const oscEnv={...process.env,ETTY_E2E_ROOT:root,ETTY_E2E_PROFILE:oscProfile,ETTY_E2E_PHASE:'osc7501',ETTY_E2E_NODE:process.execPath,
      HOME:home,USERPROFILE:home,ZDOTDIR:home,TMPDIR:temp,TEMP:temp,TMP:temp,
      XDG_CONFIG_HOME:join(oscProfile,'config'),XDG_CACHE_HOME:join(oscProfile,'cache'),XDG_DATA_HOME:join(oscProfile,'data')}
    delete oscEnv.ELECTRON_RUN_AS_NODE;delete oscEnv.ELECTRON_RENDERER_URL
    const oscResult=spawnSync(require('electron'),[join(root,'scripts','test-electron.cjs')],{cwd:root,env:oscEnv,stdio:'inherit',timeout:120000,killSignal:'SIGKILL',shell:false})
    if(oscResult.error)throw oscResult.error
    assert.equal(oscResult.status,0);assert.equal(oscResult.signal,null)
  }
  console.log('[eTty E2E] All scenarios passed')
} catch (error) {
  console.error('[eTty E2E]', error)
  process.exitCode = 1
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
