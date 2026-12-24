import test from 'node:test'
import assert from 'node:assert/strict'
import {GitStatusService} from '../../renderer/services/git-status-service.js'
import {StateStore} from '../../renderer/core/state-store.js'
import {EventBus} from '../../renderer/core/event-bus.js'
test('Git summary is exact successful path/context, clean differs from unavailable, stale results rejected',async()=>{
 const store=new StateStore(), bus=new EventBus()
 let result={files:[],branch:'main',totalAdditions:0,totalDeletions:0}
 const service=new GitStatusService({store,eventBus:bus,api:{gitGetRoot:async p=>p,gitGetStatus:async()=>result}})
 try{
   await service.setRootPath('/a')
   assert.equal(service.summaryFor('/a').files,0)
   assert.equal(service.summaryFor('/a',{kind:'ssh',sessionId:1}),null)
   assert.equal(service.summaryFor('/a/nested'),null)
   await service.setRootPath('/b');assert.equal(service.summaryFor('/a'),null)
   result={error:'unavailable'};await service._poll();assert.equal(service.summaryFor('/b'),null)
 }finally{service.destroy()}
})
test('A→B→A rejects old poll even when same path and context',async()=>{
 const store=new StateStore(), bus=new EventBus()
 let release
 let first=true
 const service=new GitStatusService({store,eventBus:bus,api:{gitGetRoot:async p=>p,gitGetStatus:async()=>first?(first=false,new Promise(r=>release=r)):{files:[],branch:'new'}}})
 try{
   const pending=service.setRootPath('/a')
   await Promise.resolve();assert.ok(release)
   await service.setRootPath('/b')
   await service.setRootPath('/a')
   release({files:[],branch:'old'})
   await pending
   assert.equal(service.summaryFor('/a'),null)
   await service._poll()
   assert.equal(service.summaryFor('/a').branch,'new')
 }finally{service.destroy()}
})
