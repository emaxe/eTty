import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, cpSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, platform, arch, release, cpus, totalmem, loadavg } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { parseArgs, summarize, classifyRun, validatePhases } from './perf-common.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const modes = parseArgs(process.argv.slice(2))
const full = modes.full
const outputDir = mkdtempSync(join(tmpdir(), 'etty-r09-results-'))
const sandbox = mkdtempSync(join(tmpdir(), 'etty-r09-profiles-'))
const prepared = join(sandbox, 'prepared')
const preparedHome = join(sandbox, 'prepared-files')
const report = { schema: 1, mode: full ? 'full' : 'quick', started: new Date().toISOString(), conditions: { platform: platform(), release: release(), arch: arch(), cores: cpus().length, cpu: cpus()[0]?.model, ramMiB: totalmem()/1048576, node: process.version, electron: require('electron/package.json').version, load: loadavg() }, attempts: [] }
let child = null, stopping = false
function persist() { writeFileSync(join(outputDir, 'results.json'), JSON.stringify(report, null, 2)) }
console.log('R09 results:', outputDir)
persist()
for (const sig of ['SIGINT','SIGTERM']) process.on(sig, () => { stopping = true; child?.kill('SIGTERM') })
function cleanEnv(home, profile, temp) {
  // Allow only OS/window/session essentials. No user token or SSH-agent variables.
  const env = {}
  for (const key of ['PATH','SHELL','LANG','LC_ALL','LC_CTYPE','TERM','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS','SYSTEMROOT','SystemRoot','WINDIR','ComSpec','PATHEXT','USERNAME','LOGNAME','USER','__CF_USER_TEXT_ENCODING']) if (process.env[key]) env[key] = process.env[key]
  Object.assign(env,{HOME:home,USERPROFILE:home,ZDOTDIR:home,TMPDIR:temp,TEMP:temp,TMP:temp,
    XDG_CONFIG_HOME:join(profile,'config'),XDG_CACHE_HOME:join(profile,'cache'),XDG_DATA_HOME:join(profile,'data')})
  return env
}
let seq = 0
async function run(scenario, variant, index, seed=false) {
  if (stopping) return
  const runId = String(++seq), nonce = randomBytes(12).toString('hex')
  const box = mkdtempSync(join(sandbox,'run-'))
  const profile = seed ? prepared : join(box,'profile')
  const home = seed || variant==='prepared' ? preparedHome : join(box,'files')
  const temp = join(box,'temp')
  mkdirSync(profile,{recursive:true}); mkdirSync(home,{recursive:true}); mkdirSync(temp)
  writeFileSync(join(home,'fixture.txt'),'R09 synthetic file')
  writeFileSync(join(home,'fixture2.txt'),'R09 synthetic file two')
  cpSync(join(root,'scripts','perf-fixture.cjs'),join(home,'perf-fixture.cjs'))
  if(variant==='prepared') cpSync(prepared,profile,{recursive:true})
  if(scenario==='trackpad' && variant!=='S') {
    mkdirSync(join(profile,'eTty'),{recursive:true})
    writeFileSync(join(profile,'eTty','config.json'),JSON.stringify({version:1,terminal:{radialMenu:{enabled:variant==='ON',gesture:'two-finger-double-tap'},swipeHorizontal:'off',swipeVertical:'off'}}))
  }
  let env=cleanEnv(home,profile,temp)
  Object.assign(env,{ETTY_PERF_ROOT:root,ETTY_PERF_PROFILE:profile,ETTY_PERF_SCENARIO:scenario,ETTY_PERF_VARIANT:variant,ETTY_PERF_MODE:full?'full':'quick',ETTY_PERF_NONCE:nonce,ETTY_PERF_INDEX:String(index),ETTY_PERF_SEED:seed?'1':'0'})
  const s=variant==='S'
  if(s) Object.assign(env,{ETTY_SMOKE_ROOT:root,ETTY_SMOKE_PROFILE:profile})
  const result={runId,scenario,variant,index,seed,phases:[],markers:{},metrics:[],main:[],trackpad:[],errors:[]}
  const started=performance.now()
  let timeout=false, exitCode=null, signal=null, last='', buffer='', stderr='', smokeOK=false, smokeLoaded=false, nativeError=false
  try {
    const outcome=await new Promise(resolve=>{
      const proc=child=spawn(require('electron'),[join(root,'scripts',s?'smoke-electron.cjs':'perf-desktop.cjs')],{cwd:home,env,stdio:['ignore','pipe','pipe'],shell:false})
      const deadline=setTimeout(()=>{timeout=true;proc.kill('SIGTERM');setTimeout(()=>{if(proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGKILL')},3000).unref()}, scenario==='idle' ? 210000 : scenario==='lifecycle'?250000:scenario==='terminal'||scenario==='diagnostics'?150000:45000)
      function consume(line) {
        const m=line.match(/\[MainDiagnostics\] Watchers=(\d+) PTYs=(\d+) HeapMB=([\d.]+) RSSMB=([\d.]+)/)
        if(m) result.main.push({elapsed:performance.now()-started,watchers:+m[1],ptys:+m[2],heapMiB:+m[3],rssMiB:+m[4]})
        if(s) {
          if(line.includes('[eTty smoke] Trackpad addon loaded; native device count:')) {smokeLoaded=true;const n=line.match(/native device count: (\d+)/);result.deviceCount=n?+n[1]:null}
          if(line.includes('[eTty smoke] window, preload and terminal OK:')) smokeOK=true
          if(line.includes('[Trackpad] поток касаний запущен')) result.trackpad.push({phase:'start',ok:true})
        }
        if(!line.startsWith('R09:'+nonce+':'))return
        try {
          const item=JSON.parse(line.slice(('R09:'+nonce+':').length))
          if(item.type==='phase') {
            if(result.markers[item.name]!==undefined) throw Error('duplicate phase')
            result.markers[item.name]=performance.now()-started; result.phases.push(item.name);last=item.name
          } else if(item.type==='metrics') result.metrics.push(item.value)
          else if(item.type==='trackpad') result.trackpad.push(item.value)
          else if(item.type==='data') Object.assign(result,item.value)
          else if(item.type==='error') result.errors.push(item.code)
        } catch {result.errors.push('invalid-marker')}
      }
      child.stdout.on('data',data=>{
        buffer+=data.toString(); let i
        while((i=buffer.indexOf('\n'))>=0){consume(buffer.slice(0,i));buffer=buffer.slice(i+1)}
        if(buffer.length>65536)buffer=buffer.slice(-4096)
      })
      child.stderr.on('data',data=>{stderr=(stderr+data.toString()).slice(-4096);if(/Napi::Error|libc\+\+abi/.test(stderr)) nativeError=true})
      child.once('error',()=>{clearTimeout(deadline);result.errors.push('spawn-error');resolve({code:null,signal:null})})
      child.once('close',(code,sig)=>{clearTimeout(deadline);if(buffer)consume(buffer);resolve({code,signal:sig})})
    })
    exitCode=outcome.code;signal=outcome.signal
    if(s){result.markers.complete=smokeOK?performance.now()-started:null;result.loaded=smokeLoaded;last=smokeOK?'smoke-success':'unknown'}
    result.elapsed=performance.now()-started
    Object.assign(result,{exitCode,signal,timeout,last,nativeError,status:classifyRun({exitCode,signal,timeout,complete:s?smokeOK:validatePhases(result.phases),errors:result.errors})})
    console.log(runId,scenario,variant,index,result.status,Math.round(result.elapsed)+'ms',last)
  } finally {
    child=null;report.attempts.push(result);persist();rmSync(box,{recursive:true,force:true})
  }
  return result
}
try {
  for(const scenario of modes.scenarios){
    if(stopping)break
    if(platform()==='win32' && scenario!=='trackpad'){report.attempts.push({scenario,status:'skipped',reason:'POSIX probe not validated on Windows'});continue}
    if(scenario==='startup'){
      const seed=await run('startup','seed',0,true)
      if(seed?.status!=='ok')continue
      if(full)await run('startup','warmup',0)
      for(let i=1;i<=(full?7:1);i++) for(const mode of ['clean','prepared'])await run('startup',mode,i)
    }else if(scenario==='trackpad'){
      if(platform()!=='darwin'){report.attempts.push({scenario,status:'skipped',reason:'macOS only'});continue}
      let errors=0
      outer:for(let i=1;i<=(full?10:1);i++) for(const v of ['S','OFF','ON']){
        const r=await run(scenario,v,i)
        if(r?.status!=='ok'&&++errors>=2){report.attempts.push({scenario,status:'skipped',reason:'stopped after recurring failures'});break outer}
      }
    }else if(scenario==='diagnostics'){
      for(let i=1;i<=(full?3:1);i++) for(const v of i%2?['OFF','ON']:['ON','OFF'])await run(scenario,v,i)
    }else for(let i=1;i<=(full?3:1);i++)await run(scenario,'default',i)
  }
} finally {
  report.finished=new Date().toISOString();report.interrupted=stopping;report.summary={};for(const a of report.attempts){const key=a.scenario+'/'+(a.variant||'');const group=report.summary[key]??={runs:0,errors:0,elapsed:[],T3:[],T4:[]};group.runs++;if(a.status!=='ok')group.errors++;else{group.elapsed.push(a.elapsed);if(a.markers?.T3!=null)group.T3.push(a.markers.T3);if(a.markers?.T4!=null)group.T4.push(a.markers.T4)}}for(const group of Object.values(report.summary))for(const field of ['elapsed','T3','T4'])group[field]=summarize(group[field]);persist()
  rmSync(sandbox,{recursive:true,force:true})
}
if(stopping||report.attempts.some(x=>x.status==='error')||!report.attempts.some(x=>x.status==='ok'))process.exitCode=1
