import { readFileSync } from 'node:fs'
import { summarize, delta } from './perf-common.mjs'
const files=process.argv.slice(2)
if(files.length<1||files.length>2)throw Error('usage: node scripts/perf-report.mjs before.json [after.json]')
const reports=files.map(file=>JSON.parse(readFileSync(file,'utf8')))
const format=(s,d=2)=>s.n? s.median.toFixed(d)+' ['+s.min.toFixed(d)+'..'+s.max.toFixed(d)+'] n='+s.n+(s.p95!==null?' p95='+s.p95.toFixed(d):''):'—'
for(const [i,report] of reports.entries()){
  console.log('\n### '+(i===0?'Before / baseline':'After / repeat')+' — '+report.mode)
  console.log('Attempts '+report.attempts.length+', exit 0 '+report.attempts.filter(a=>a.status==='ok').length+', failed '+report.attempts.filter(a=>a.status==='error').length)
  console.log('| Scenario / variant | n / errors | T3 ms | T4 ms | Exit ms |');console.log('|---|---|---|---|---|')
  for(const key of new Set(report.attempts.map(a=>a.scenario+'/'+a.variant))){
    const all=report.attempts.filter(a=>a.scenario+'/'+a.variant===key),ok=all.filter(a=>a.status==='ok')
    console.log('| '+key+' | '+ok.length+'/'+(all.length-ok.length)+' | '+format(summarize(ok.map(a=>a.markers?.T3)))+' | '+format(summarize(ok.map(a=>a.markers?.T4)))+' | '+format(summarize(ok.map(a=>a.elapsed)))+' |')
  }
  console.log('\n| Idle run / level | process | CPU % median [min..max] | Working set MiB median [min..max] |')
  console.log('|---|---|---|---|')
  for(const a of report.attempts.filter(a=>a.scenario==='idle'&&a.snapshots)){
    for(const p of a.snapshots){
      const m=a.metrics.filter(m=>m.phase===p.phase)
      const types=new Set(m.flatMap(m=>m.processes.map(z=>z.mainRenderer?'main-renderer':z.type)))
      for(const t of types){
        const samples=m.flatMap(m=>m.processes.filter(z=>(z.mainRenderer?'main-renderer':z.type)===t))
        console.log('| '+a.index+(a.status==='ok'?'':' (exit failed)')+' / '+p.phase+' | '+t+' | '+format(summarize(samples.map(z=>z.cpu)))+' | '+format(summarize(samples.map(z=>z.workingSetMiB)))+' |')
      }
      console.log('| '+a.index+(a.status==='ok'?'':' (exit failed)')+' / '+p.phase+' | main JS heap (MiB) | — | '+format(summarize(m.map(x=>x.heapMiB)))+' |')
    }
  }
  console.log('\n| Scenario / run | idle latency ms | background latency ms | Active KiB/s | Hidden switch ms | Overflow switch ms | Overflow truncated / queue afterward |')
  console.log('|---|---|---|---|---|---|---|')
  for(const a of report.attempts.filter(a=>a.idleLatencyMs&&(a.status==='ok'||a.raf?.ordered===false))){
    console.log('| '+a.scenario+'/'+a.variant+'/'+a.index+(a.status==='ok'?'':' (RAF order failed after metrics)')+' | '+format(summarize(a.idleLatencyMs))+' | '+format(summarize(a.backgroundLatencyMs))+' | '+((a.active.bytes/1024)/(a.active.ms/1000)).toFixed(1)+' | '+a.hidden.switchMs.toFixed(2)+' | '+a.overflow.switchMs.toFixed(2)+' | '+String(a.overflow.truncated??a.overflowFlag)+' / '+a.overflow.afterQueue+' |')
  }
  console.log('\n| Lifecycle run / checkpoint | Tabs / PTY | EventBus / Store | DOM | Pending / RAF | diagnostics PID / xterm maps | Main watcher/PTy last |')
  console.log('|---|---|---|---|---|---|---|')
  for(const a of report.attempts.filter(a=>a.checkpoints)){
    for(const c of a.checkpoints)console.log('| '+a.index+'/'+c.cycle+' | '+c.tabs+'/'+c.live+' | '+c.events+'/'+c.store+' | '+c.dom+' | '+c.pending+'/'+c.raf+' | '+c.diagnosticsPty+'/'+c.diagnosticsXterm+' | '+(a.main.length?a.main.at(-1).watchers+'/'+a.main.at(-1).ptys:'—')+' |')
  }
  console.log('\n| Trackpad mode/run | loaded | successful start | callbacks | stop completed | exit/signal | last phase |')
  console.log('|---|---|---|---|---|---|---|')
  for(const a of report.attempts.filter(a=>a.scenario==='trackpad')){
    const t=a.trackpad?.findLast(z=>z.phase==='will-quit')||a.trackpadSummary||{}
    console.log('| '+a.variant+'/'+a.index+' | '+(t.loaded??a.loaded??'—')+' | '+(t.startOK??(a.trackpad?.filter(z=>z.phase==='start'&&z.ok).length||'—'))+' | '+(t.callbacks??'—')+' | '+(a.trackpad?.some(z=>z.phase==='stop-exit')?a.trackpad.filter(z=>z.phase==='stop-exit').length:(t.stopOK??'—'))+' | '+(a.exitCode??'—')+'/'+(a.signal??'—')+' | '+(a.last??a.reason??'—')+' |')
  }
  const failures=report.attempts.filter(a=>a.status!=='ok')
  if(failures.length){console.log('\nFailures / unavailable:');for(const a of failures)console.log('- '+a.scenario+'/'+a.variant+' #'+a.index+': '+a.status+', exit='+a.exitCode+', timeout='+a.timeout+', signal='+a.signal+', errors='+(a.errors||[]).join(',')+', '+(a.reason||''))}
}

if(reports.length===2){
  const [before,after]=reports
  function values(report){
    const map=new Map(),put=(key,val)=>{if(!Number.isFinite(val))return;const a=map.get(key)||[];a.push(val);map.set(key,a)}
    for(const a of report.attempts){
      if(a.scenario==='startup'&&['clean','prepared'].includes(a.variant)&&a.status==='ok'){
        for(const k of ['T3','T4'])put('startup '+a.variant+' '+k+' ms',a.markers[k])
      }
      if(a.scenario==='idle'&&a.snapshots){
        for(const p of a.snapshots){
          const samples=a.metrics.filter(m=>m.phase===p.phase)
          const types=new Set(samples.flatMap(m=>m.processes.map(z=>z.mainRenderer?'main-renderer':z.type)))
          for(const t of types){
            const ps=samples.flatMap(m=>m.processes.filter(z=>(z.mainRenderer?'main-renderer':z.type)===t))
            put('idle '+p.phase+' '+t+' CPU %',summarize(ps.map(z=>z.cpu)).median)
            put('idle '+p.phase+' '+t+' working set MiB',summarize(ps.map(z=>z.workingSetMiB)).median)
          }
          put('idle '+p.phase+' main heap MiB',summarize(samples.map(z=>z.heapMiB)).median)
        }
      }
      if(a.idleLatencyMs&&(a.status==='ok'||a.raf?.ordered===false)){
        const key=a.scenario+'/'+a.variant
        put(key+' idle latency ms',summarize(a.idleLatencyMs).median)
        put(key+' background latency ms',summarize(a.backgroundLatencyMs).median)
        put(key+' active KiB/s',a.active.bytes/1024/(a.active.ms/1000))
        put(key+' switch ms',a.hidden.switchMs)
        if(a.sampleTimes?.length)put(key+' DOM sample ms',summarize(a.sampleTimes).median)
      }
      if(a.checkpoints?.length){const c=a.checkpoints.at(-1);for(const k of ['tabs','live','diagnosticsPty','diagnosticsXterm','dom','events','store','pending','raf'])put('lifecycle settled '+k,c[k])}
    }
    return map
  }
  const a=values(before),b=values(after)
  console.log('\n### Comparison (medians of independent runs, not pooled time samples)')
  console.log('| Metric | Before | After | Δ absolute | Δ % |');console.log('|---|---|---|---|---|')
  for(const [k,x] of a){const y=b.get(k);if(!y)continue;const v=summarize(x),w=summarize(y),d=delta(v.median,w.median);console.log('| '+k+' | '+format(v)+' | '+format(w)+' | '+(d.absolute?.toFixed(2)??'—')+' | '+(d.percent?.toFixed(2)??'—')+' |')}
}
