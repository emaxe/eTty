import test from 'node:test'
import assert from 'node:assert/strict'
import { EditorDrafts } from '../../renderer/core/editor-drafts.js'
const flushMicro=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(){
 let time=0,timers=new Map(),seq=0,changes=[],removals=[],text='base',revision=0
 const api={draftBind:async()=>({ok:true,id:'id'+(++seq)}),draftPut:async x=>{changes.push(x);return {ok:true,entry:{revision:++revision,savedAt:time}}},draftRemove:async x=>{removals.push(...x);return{ok:true,results:x.map(()=>({ok:true}))}}}
 let timerId=0
 const d=new EditorDrafts({api,now:()=>time,setTimer:(fn,ms)=>{const id=++timerId;timers.set(id,{fn,at:time+ms});return id},clearTimer:id=>timers.delete(id)})
 d.setConsent({local:true,ssh:false})
 const owner={pid:1},tab={view:{state:{doc:{toString:()=>text}}},modified:false,originalContent:'base',originalMtime:1}
 d.register(owner,'/a',tab)
 async function tick(ms){time+=ms;for(const [id,t] of [...timers])if(t.at<=time){timers.delete(id);t.fn()}await flushMicro();for(const s of d.states.values())if(s.flight)await s.flight}
 function type(value){text=value;tab.modified=value!=='base';d.change(tab)}
 return {d,api,tab,owner,changes,removals,tick,type,timers}
}
test('D1/D4 debounce, 5s limit and empty string',async()=>{const f=fixture();await flushMicro();f.type('a');await f.tick(999);assert.equal(f.changes.length,0);await f.tick(1);assert.equal(f.changes[0].text,'a')
 for(let i=0;i<10;i++){f.type('x'+i);await f.tick(500)}
 assert.equal(f.changes.length,2);assert.equal(f.changes[1].text,'x9')
 f.type('');await f.tick(1000);assert.equal(f.changes.at(-1).text,'');f.d.destroy()
})
test('C2 delayed put followed by clear deletes confirmed revision; subsequent edits get new id',async()=>{const f=fixture();await flushMicro();let deferred;const orig=f.api.draftPut;f.api.draftPut=x=>new Promise(resolve=>deferred=async()=>resolve(await orig(x)))
 f.type('one');const s=f.d.states.get(f.tab);const flight=f.d.flush(s);while(!deferred)await flushMicro();f.type('base');await deferred();await flight;await flushMicro();assert.equal(f.removals[0].revision,1)
 const old=f.removals[0].id;f.api.draftPut=orig;f.type('fresh');await f.tick(1000);assert.notEqual(f.changes.at(-1).id,old);f.d.destroy()
})
test('D3 disable stops timers; enabling picks dirty buffers',async()=>{const f=fixture();await flushMicro();f.type('a');f.d.setConsent({local:false,ssh:false});await f.tick(1000);assert.equal(f.changes.length,0);f.d.setConsent({local:true,ssh:false});await f.tick(1000);assert.equal(f.changes.length,1);f.d.destroy()})

test('D2 SSH owner bindings survive disconnect and do not collide between equal paths',async()=>{
 const f=fixture();const {d,api}=f;d.setConsent({local:true,ssh:true})
 const bindings=[];api.draftBind=async x=>{bindings.push({...x});return{ok:true,id:'ssh'+x.pid}}
 const a={pid:11,ssh:{connectionId:'A'}},b={pid:12,ssh:{connectionId:'B'}}
 const ta={modified:true,originalContent:'base',originalMtime:1,view:{state:{doc:{toString:()=> 'one'}}}},tb={modified:true,originalContent:'base',originalMtime:1,view:{state:{doc:{toString:()=> 'two'}}}}
 d.register(a,'/same',ta);d.register(b,'/same',tb);await flushMicro()
 d.change(ta);d.change(tb);d.disconnect(a);a.pid=null
 await f.tick(0);assert.equal(f.changes[0].id,'ssh11');await f.tick(1000);assert.equal(f.changes[1].id,'ssh12')
 assert.deepEqual(bindings.map(x=>[x.pid,x.path]),[[11,'/same'],[12,'/same']]);d.destroy()
})
