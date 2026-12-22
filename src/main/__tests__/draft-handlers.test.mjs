import test from 'node:test'
import assert from 'node:assert/strict'
import { registerDraftHandlers } from '../ipc-handlers/draft-handlers.js'
import { IPC_CHANNELS as I } from '../../shared/ipc-channels.js'
import { EventEmitter } from 'node:events'
const id='00000000-0000-4000-8000-000000000000'
test('I1 rejects other senders and iframe; validates context, owner, live SSH identity and consent',async()=>{
 const methods=new Map(),wc=Object.assign(new EventEmitter(),{id:1,mainFrame:{}}),event={sender:wc,senderFrame:wc.mainFrame}
 const profile={id:'p',host:'host',user:'u',port:22},live={fsProvider:{},draftIdentity:{connectionId:'p',host:'host',user:'u',port:22}}
 const ptyManager={sessions:new Map([[1,{webContents:wc,isSsh:false}],[2,{webContents:wc,isSsh:true}]])}
 const calls=[];const store={status:async()=>({ok:true,consent:{local:true,ssh:false},available:true}),bindDocument:(o,r)=>{calls.push(r);return {ok:true,id,documentId:id,resource:r}},releaseOwner:()=>{},put:()=>({ok:true}),open:()=>({ok:true})}
 registerDraftHandlers({handle:(k,v)=>methods.set(k,v)},{draftStore:store,getWindow:()=>({webContents:wc}),ptyManager,sshSessionRegistry:{get:()=>live},sshStore:{loadConnections:async()=>[profile]}})
 assert.equal((await methods.get(I.DRAFT_BIND)({sender:{},senderFrame:{}},{kind:'local',pid:1,path:'/a'})).code,'invalid')
 assert.equal((await methods.get(I.DRAFT_BIND)({...event,senderFrame:{}},{kind:'local',pid:1,path:'/a'})).code,'invalid')
 const local=await methods.get(I.DRAFT_BIND)(event,{kind:'local',pid:1,path:'/a'});assert.equal(local.ok,true)
 assert.equal((await methods.get(I.DRAFT_BIND)(event,{kind:'ssh',pid:2,path:'/a'})).code,'disabled')
 assert.equal((await methods.get(I.DRAFT_CONTEXT)(event,{kind:'ssh',pid:2,path:'/a'})).resource.host,'host')
 profile.host='different';assert.equal((await methods.get(I.DRAFT_CONTEXT)(event,{kind:'ssh',pid:2,path:'/a'})).code,'stale')
 assert.equal((await methods.get(I.DRAFT_OPEN)(event,{id:'../../outside',revision:1})).code,'invalid')
 assert.equal(calls.length,1)
})
