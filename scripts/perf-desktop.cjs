const {app,dialog,screen,safeStorage}=require('electron')
const {join}=require('node:path')
const {mkdirSync}=require('node:fs')
const {performance}=require('node:perf_hooks')
const {setTimeout:delay}=require('node:timers/promises')
const {execFileSync}=require('node:child_process')
const {markerProbe}=require('./perf-probe.cjs')
const root=process.env.ETTY_PERF_ROOT,profile=process.env.ETTY_PERF_PROFILE,scenario=process.env.ETTY_PERF_SCENARIO,variant=process.env.ETTY_PERF_VARIANT,nonce=process.env.ETTY_PERF_NONCE,full=process.env.ETTY_PERF_MODE==='full',seed=process.env.ETTY_PERF_SEED==='1'
if(!root||!profile||!nonce)throw Error('Use perf:desktop')
for(const [k,v] of Object.entries({userData:profile,sessionData:profile,logs:join(profile,'logs'),home:process.env.HOME,temp:process.env.TMPDIR})) {mkdirSync(v,{recursive:true}); app.setPath(k,v)}
app.setAppPath(root)
// Empty isolated profile, never use the real cryptographic backend.
safeStorage.isAsyncEncryptionAvailable=async()=>false
dialog.showMessageBox=async(_,o)=>{if(o.title!=='Восстановление вкладок')throw Error('unexpected-dialog');return{response:0}}
const emit=(type,value)=>console.log('R09:'+nonce+':'+JSON.stringify(type==='phase'?{type,name:value}:type==='error'?{type,code:value}:{type,value}))
const fail=code=>{emit('error',code);app.exit(1)}
process.on('unhandledRejection',()=>fail('unhandled-rejection'))
process.on('uncaughtException',()=>fail('uncaught-exception'))
let track={loaded:false,start:0,startOK:0,callbacks:0,stop:0,stopOK:0,devices:null}
if(scenario==='trackpad'){
  const original=process.dlopen
  process.dlopen=function(mod,path,...args){
    const r=original.call(this,mod,path,...args)
    if(path.endsWith('/trackpad.node')){
      track.loaded=true
      const addon=mod.exports
      track.devices=addon.deviceCount()
      const start=addon.start,stop=addon.stop
      addon.start=function(cb){track.start++;emit('trackpad',{phase:'start-enter'});const ok=start.call(this,(...x)=>{track.callbacks++;return cb(...x)});if(ok)track.startOK++;emit('trackpad',{phase:'start-exit',ok});return ok}
      addon.stop=function(...x){track.stop++;emit('trackpad',{phase:'stop-enter'});const r=stop.apply(this,x);track.stopOK++;emit('trackpad',{phase:'stop-exit'});return r}
      emit('trackpad',{phase:'loaded',devices:track.devices})
    }
    return r
  }
}
app.whenReady().then(()=>emit('phase','T1'))
app.on('window-all-closed',()=>{if(scenario==='trackpad')emit('trackpad',{phase:'window-all-closed',...track})})
app.on('will-quit',()=>{if(scenario==='trackpad')emit('trackpad',{phase:'will-quit',...track})})
app.once('browser-window-created',(_,win)=>{
  win.webContents.once('did-fail-load',()=>fail('load-failure'))
  win.webContents.once('did-finish-load',async()=>{
    emit('phase','T2')
    const wc=win.webContents, e=expr=>wc.executeJavaScript(expr)
    const until=async(expr,label,timeout=10000)=>{const end=Date.now()+timeout;while(Date.now()<end){if(await e(expr))return;await delay(40)}throw Error(label)}
    let timer,plateau='startup'
    const metrics=()=>{try {
      const mem=process.memoryUsage()
      emit('metrics',{phase:plateau,elapsed:performance.now(),rssMiB:mem.rss/1048576,heapMiB:mem.heapUsed/1048576,processes:app.getAppMetrics().map(m=>({type:m.type,pid:m.pid,creationTime:m.creationTime,mainRenderer:m.pid===wc.getOSProcessId(),cpu:m.cpu?.percentCPUUsage??null,workingSetMiB:m.memory?.workingSetSize!=null?m.memory.workingSetSize/1024:null}))})
    } catch{}}
    const snapshot=()=>e(`(()=>{const b=window.__tabBar,d=window.__diagnostics;return {tabs:b.tabs.length,live:b.tabs.filter(t=>t.pid).length,pending:b.tabs.reduce((n,t)=>n+t._pendingDataSize,0),raf:b.tabs.filter(t=>t._writeRaf).length,renderer:b.getActive()?._rendererType||null,cols:b.getActive()?.term.cols,rows:b.getActive()?.term.rows,scrollback:b.getActive()?.term.options.scrollback,events:[...window.__eventBus._listeners.values()].reduce((n,s)=>n+s.size,0),store:window.__appStore._listeners.size,dom:document.querySelectorAll('*').length,heapMiB:performance.memory?performance.memory.usedJSHeapSize/1048576:null,diagnosticsPty:d._ptyDataCounter.size,diagnosticsXterm:d._xtermStates?.size||0,samples:d._samples.length}})()`)
    const add=async()=>{const n=await e('window.__tabBar.tabs.length');await e("document.querySelector('#tab-add').click()");await until(`window.__tabBar.tabs.length===${n+1} && window.__tabBar.getActive()?.pid && window.__tabBar.getActive()?.lastOutputAt`,'add-tab')}
    const close=async(n)=>{const count=await e('window.__tabBar.tabs.length');await e(`window.__tabBar.tabs[${n}].element.querySelector('.tab-close').click()`);await until(`window.__tabBar.tabs.length===${count-1}`,'close-tab')}
    const switchTo=async(n)=>{await e(`window.__tabBar.tabs[${n}].element.click()`);await until(`window.__tabBar.activeIndex===${n}`,'switch-tab')}
    async function openFile(name) {
      const ending = '/'+name
      const find = `Array.from(document.querySelectorAll('.tree-node-row')).find(el=>el.dataset.path?.endsWith(${JSON.stringify(ending)}))`
      await until(`!!(${find})`, 'fixture-visible')
      await e(`(${find}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}))`)
      await until(`document.querySelector('.editor-tab.active')?.dataset.path?.endsWith(${JSON.stringify(ending)})`, 'fixture-open')
    }
    // Exercise the actual queued RAF through a renderer-only test scheduler.
    // Only capture the frame scheduled while this exact live tab's write buffer
    // is being created; unrelated application RAF callbacks run unchanged.
    const rafExperiment=()=>e(`(async()=>{
      const bar=window.__tabBar,tab=bar.tabs[1],neighbor=bar.tabs[0],api=window.electronAPI;
      const originalRAF=window.requestAnimationFrame,originalCancel=window.cancelAnimationFrame;
      let held=null, seq=0, cancelled=0;
      const wait=async(test,label)=>{const until=performance.now()+7000;while(performance.now()<until){if(test())return;await new Promise(r=>setTimeout(r,10))}throw Error(label)};
      const lines=t=>{const b=t.term.buffer.active;return Array.from({length:Math.min(40,b.baseY+b.cursorY+1)},(_,i)=>b.getLine(Math.max(0,b.baseY+b.cursorY-39)+i)?.translateToString(true)||'')};
      const command=s=>"printf '%s%s"+String.fromCharCode(92)+"n' R09-RAF- "+s+String.fromCharCode(13);
      window.requestAnimationFrame=function(cb){if(!held&&tab._writeBuffer&&tab._writeRaf==null){held={id:2000000000+(++seq),cb};return held.id}return originalRAF.call(window,cb)};
      window.cancelAnimationFrame=function(id){if(held?.id===id){held=null;cancelled++;return}return originalCancel.call(window,id)};
      try{
        await wait(()=>tab._writeRaf==null,'raf-before-idle');
        api.ptyWrite(tab.pid,command('FIRST'));
        await wait(()=>held&&tab._writeBuffer?.join('').includes('R09-RAF-FIRST'),'raf-first-held');
        neighbor.element.click();await wait(()=>bar.getActive()===neighbor,'raf-switch-away');
        api.ptyWrite(tab.pid,command('SECOND'));
        await wait(()=>tab._pendingData.join('').includes('R09-RAF-SECOND'),'raf-second-pending');
        tab.element.click();await wait(()=>bar.getActive()===tab,'raf-switch-back');
        if(held){const item=held;held=null;item.cb(performance.now())}
        await wait(()=>lines(tab).some(s=>s.includes('R09-RAF-FIRST'))&&lines(tab).some(s=>s.includes('R09-RAF-SECOND')),'raf-order-visible');
        const l=lines(tab),first=l.findIndex(s=>s.includes('R09-RAF-FIRST')),second=l.findIndex(s=>s.includes('R09-RAF-SECOND'));
        const ordered=first>=0&&second>first,neighbourClean=!lines(neighbor).some(s=>/R09-RAF-(FIRST|SECOND)/.test(s));
        await wait(()=>tab._writeRaf==null,'raf-between-idle');
        api.ptyWrite(tab.pid,command('CLOSE'));
        await wait(()=>held&&tab._writeBuffer?.join('').includes('R09-RAF-CLOSE'),'raf-close-held');
        tab.element.querySelector('.tab-close').click();await wait(()=>bar.tabs.length===1,'raf-close');
        return {ordered,neighbourClean,closeCancelled:!held&&tab._writeRaf==null&&tab._writeBuffer==null,cancelled,remainingTabs:bar.tabs.length};
      }finally{window.requestAnimationFrame=originalRAF;window.cancelAnimationFrame=originalCancel;if(held&&bar.tabs.includes(tab)){const item=held;held=null;item.cb(performance.now())}}
    })()`)
    let counter=0
    const response=async(n=0)=>{const tag='P'+(++counter)+'X'+nonce.slice(0,5).toUpperCase(), marker='R09-'+tag+'-DONE'
      return e(`(async()=>{const t=window.__tabBar.tabs[${n}].term;const marker=${JSON.stringify(marker)}, command=${JSON.stringify("printf '%s%s\\n' R09-"+tag+"- DONE\r")};const start=performance.now();return await new Promise((resolve,reject)=>{const probe=(${markerProbe.toString()})(window.__tabBar.tabs[${n}].pid,marker,command);const off=window.electronAPI.onPtyData((pid,d)=>probe.accept(pid,d));const timeout=setTimeout(()=>{sub.dispose();off?.();reject(Error('probe-timeout-raw-'+probe.found))},7000);const sub=t.onWriteParsed(()=>{const b=t.buffer.active;for(let i=Math.max(0,b.baseY+b.cursorY-15);i<=b.baseY+b.cursorY;i++){if(b.getLine(i)?.translateToString(true).includes(marker)){clearTimeout(timeout);sub.dispose();off?.();if(!probe.found||probe.duplicate)reject(Error('probe-mismatch'));else resolve(performance.now()-start);return}}});t.input(command,true)})})()`)
    }
    const block=async(n,bytes,hidden=false)=>{
      const tag='B'+(++counter);let mark='R09-'+tag+'-DONE'
      const command='node perf-fixture.cjs block '+bytes+' '+tag+'\r'
      const begin=performance.now()
      if(hidden){
        // PTY input is explicit for an inactive terminal, no UI focus change.
        await e(`window.electronAPI.ptyWrite(window.__tabBar.tabs[${n}].pid,${JSON.stringify(command)})`)
        if(bytes>1024*1024){
          await until(`window.__tabBar.tabs[${n}]._oscMaybeLost`,'overflow-truncation',15000)
          // The first final marker may be intentionally discarded with the overflowing chunk.
          // Queue a separate command; the shell runs it after the synthetic generator exits.
          const followTag='F'+(++counter)
          mark='R09-'+followTag+'-DONE'
          await e(`window.electronAPI.ptyWrite(window.__tabBar.tabs[${n}].pid,${JSON.stringify("printf '%s%s\\n' R09-"+followTag+"- DONE\r")})`)
        }
        await until(`window.__tabBar.tabs[${n}]._pendingData.slice(-16).join('').slice(-4096).includes(${JSON.stringify(mark)})`,'background-end-'+bytes,15000)
        const queued=await e(`window.__tabBar.tabs[${n}]._pendingDataSize`)
        const truncated=await e(`window.__tabBar.tabs[${n}]._pendingData.some(x=>x.includes('…[truncated]'))`)
        const t=performance.now();await switchTo(n)
        await until(`(()=>{const b=window.__tabBar.tabs[${n}].term.buffer.active;for(let i=Math.max(0,b.baseY+b.cursorY-15);i<=b.baseY+b.cursorY;i++)if(b.getLine(i)?.translateToString(true).includes(${JSON.stringify(mark)}))return true;return false})()`,'background-parse')
        return {bytes,receiveMs:t-begin,switchMs:performance.now()-t,queued,truncated,afterQueue:await e(`window.__tabBar.tabs[${n}]._pendingDataSize`)}
      }
      await e(`window.__tabBar.tabs[${n}].term.input(${JSON.stringify(command)},true)`)
      await until(`(()=>{const b=window.__tabBar.tabs[${n}].term.buffer.active;for(let i=Math.max(0,b.baseY+b.cursorY-15);i<=b.baseY+b.cursorY;i++)if(b.getLine(i)?.translateToString(true).includes(${JSON.stringify(mark)}))return true;return false})()`,'block-end',15000)
      return{bytes,ms:performance.now()-begin}
    }
    try{
      const expected=variant==='prepared'?2:1
      await until(`window.__tabBar?.tabs.length===${expected} && window.__tabBar?.getActive()?.pid && window.__tabBar?.getActive()?.lastOutputAt && document.querySelector('.xterm')`,'ready',15000)
      if(variant==='prepared')await until("document.querySelector('.editor-tab.active')?.dataset.path?.endsWith('/fixture2.txt')",'prepared-active-file')
      emit('phase','T3')
      await response(expected-1);emit('phase','T4')
      const bounds=win.getContentBounds()
      emit('data',{window:{width:bounds.width,height:bounds.height,scale:screen.getDisplayMatching(bounds).scaleFactor,visible:win.isVisible(),focused:win.isFocused()},initial:await snapshot(),shellKind:await e('window.__tabBar.getActive()?.shellKind||null'),mainRssCheckMiB:process.platform!=='win32'?Number(execFileSync('ps',['-o','rss=','-p',String(process.pid)],{encoding:'utf8'}).trim())/1024:null})
      metrics();timer=setInterval(metrics,1000)
      if(scenario==='startup'&&seed){await openFile('fixture.txt');await add();await openFile('fixture2.txt')}
      if(scenario==='startup'&&variant==='prepared'){await switchTo(0);await until("document.querySelector('.editor-tab.active')?.dataset.path?.endsWith('/fixture.txt')",'prepared-first-file');await switchTo(1);await until("document.querySelector('.editor-tab.active')?.dataset.path?.endsWith('/fixture2.txt')",'prepared-second-file');emit('data',{preparedFilesVerified:true})}
      if(scenario==='idle'){
        const levels=full?[1,5,10,1]:[1,5,1],snapshots=[]
        for(const n of levels){
          while(await e('window.__tabBar.tabs.length')<n)await add()
          while(await e('window.__tabBar.tabs.length')>n)await close(await e('window.__tabBar.tabs.length-1'))
          await delay(full?5000:1000)
          plateau='idle-'+n+'-'+snapshots.length;const start=await snapshot()
          await delay(full?30000:5000)
          snapshots.push({n,phase:plateau,start,end:await snapshot()})
        }
        emit('data',{snapshots})
      }
      if(scenario==='terminal'||scenario==='diagnostics'){
        if(scenario==='diagnostics'&&variant==='ON')await e("(()=>{const d=window.__diagnostics,original=d._sample;d.__r09Samples=[];d.__r09Original=original;d._sample=function(){const t=performance.now();try{return original.call(this)}finally{d.__r09Samples.push(performance.now()-t)}};d.start(1000)})()")
        plateau='latency-idle';const idle=[],under=[]
        const amount=full?100:10
        for(let i=0;i<amount+5;i++){const v=await response();if(i>=5)idle.push(v)}
        await add();await switchTo(0)
        await e("window.electronAPI.ptyWrite(window.__tabBar.tabs[1].pid,'node perf-fixture.cjs stream 32768 STREAM\\r')")
        plateau='latency-background'
        for(let i=0;i<amount+5;i++){const v=await response();if(i>=5)under.push(v)}
        await delay(4100)
        const bg=await snapshot();const streamDone=await e("window.__tabBar.tabs[1]._pendingData.slice(-6).join('').includes('R09-STREAM-DONE')")
        await switchTo(1);await delay(300);await switchTo(0)
        plateau='blocks';const small=await block(0,1024)
        const smallIntegrity=await e(`(()=>{const b=window.__tabBar.tabs[0].term.buffer.active;const lines=[];for(let i=Math.max(0,b.baseY+b.cursorY-40);i<=b.baseY+b.cursorY;i++){const l=b.getLine(i)?.translateToString(true);if(/^\\d{5} x{57}$/.test(l))lines.push(l)}return lines.length===16&&lines.every((l,i)=>l===String(i).padStart(5,'0')+' '+('x'.repeat(57)))})()`)
        if(!smallIntegrity)throw Error('small-output-order')
        const active=await block(0,262144),hidden=await block(1,262144,true)
        await switchTo(0);const overflow=await block(1,1200000,true)
        const overflowFlag=await e('!!window.__tabBar.tabs[1]._oscMaybeLost')
        await switchTo(0);await close(1)
        const d=await snapshot()
        if(scenario==='diagnostics'&&variant==='ON'&&d.samples<2)throw Error('diagnostic-samples')
        const sampleTimes=scenario==='diagnostics'&&variant==='ON'?await e("(()=>{const d=window.__diagnostics;d.stop();const times=d.__r09Samples;d._sample=d.__r09Original;delete d.__r09Samples;delete d.__r09Original;return times})()"):[]
        emit('data',{sampleTimes,idleLatencyMs:idle,backgroundLatencyMs:under,background:bg,streamDone,small,smallIntegrity,active,hidden,overflow,overflowFlag,after:d})
        if(scenario==='terminal'){
          await add();const raf=await rafExperiment();emit('data',{raf});
          if(!raf.ordered||!raf.neighbourClean||!raf.closeCancelled)throw Error('raf-integrity')
        }
      }
      if(scenario==='lifecycle'){
        const checkpoints=[],count=full?30:5
        await add();await close(1);await delay(1000);checkpoints.push({cycle:0,...await snapshot()})
        plateau='lifecycle'
        for(let i=1;i<=count;i++){
          await add()
          // Open the generated fixture through the actual file tree, clean editor only.
          await until("Array.from(document.querySelectorAll('.tree-node-row')).some(el=>el.dataset.path?.endsWith('/fixture.txt'))",'fixture-visible')
          await e("Array.from(document.querySelectorAll('.tree-node-row')).find(el=>el.dataset.path?.endsWith('/fixture.txt')).dispatchEvent(new MouseEvent('dblclick',{bubbles:true,detail:2}))")
          await until("document.querySelector('.editor-tab.active')?.dataset.path?.endsWith('/fixture.txt')",'fixture-open')
          await response(1)
          await switchTo(0);await switchTo(1)
          if(i%2===0){await e("window.__tabBar.tabs[1].term.input('exit\\r',true)");await until('window.__tabBar.tabs.length===1','natural-exit')}
          else await close(1)
          if(i%5===0){await delay(full?1000:300);checkpoints.push({cycle:i,...await snapshot()})}
        }
        await delay(full?30000:1000);checkpoints.push({cycle:'settled',...await snapshot()})
        emit('data',{checkpoints})
      }
      if(scenario==='trackpad'){
        await delay(Number(process.env.ETTY_PERF_INDEX)%3===0?100:700)
        emit('data',{trackpadSummary:track})
        if(variant==='OFF'&&track.start>0)throw Error('OFF started')
        if(variant==='ON'&&!track.loaded)emit('trackpad',{phase:'unavailable'})
      }
      clearInterval(timer);emit('data',{final:await snapshot()});emit('phase','complete')
      if(scenario==='trackpad'&&Number(process.env.ETTY_PERF_INDEX)%2===0)win.close();else app.quit()
    }catch(err){clearInterval(timer);emit('error',String(err.message).replace(/[^A-Za-z0-9 _:-]/g,'').slice(0,100));app.exit(1)}
  })
})
require(join(root,'out/main/index.js'))
