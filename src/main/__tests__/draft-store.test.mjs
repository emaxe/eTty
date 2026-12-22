import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm,readFile,readdir,writeFile,mkdir,symlink,truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes,createCipheriv,createDecipheriv } from 'node:crypto'
import { DraftStore } from '../draft-store.js'
import { DRAFT_CONFIG as C } from '../../shared/draft-config.js'

const key=randomBytes(32)
const backend=() => ({
  calls:0, enabled:true, selected:'gnome_libsecret',
  async isAsyncEncryptionAvailable(){this.calls++;return this.enabled},
  getSelectedStorageBackend(){return this.selected},
  async encryptStringAsync(text){const iv=randomBytes(12); const cipher=createCipheriv('aes-256-gcm',key,iv); return Buffer.concat([iv,cipher.update(text,'utf8'),cipher.final(),cipher.getAuthTag()])},
  async decryptStringAsync(buf){const dec=createDecipheriv('aes-256-gcm',key,buf.subarray(0,12));dec.setAuthTag(buf.subarray(-16));return {result:Buffer.concat([dec.update(buf.subarray(12,-16)),dec.final()]).toString('utf8'),shouldReEncrypt:false}}
})
const local={kind:'local',path:'/synthetic/secret-filename'}
const ssh={kind:'ssh',path:'/synthetic/secret-filename',host:'secret-host',port:22,user:'test',connectionId:'sample'}
async function fixture(t){const home=await mkdtemp(join(tmpdir(),'etty-draft-test-'));t.after(()=>rm(home,{recursive:true,force:true}));const dir=join(home,'eTty','drafts');const safeStorage=backend();let clock=1700000000000;const opts={dir,safeStorage,platform:'linux',now:()=>clock};return {dir,safeStorage,store:new DraftStore(opts),newStore:()=>new DraftStore(opts),advance:ms=>clock+=ms}}
test('P1/P2 fresh status avoids keychain, independent and durable consent, insecure fails closed',async t=>{
 const f=await fixture(t);const d=f.store
 assert.deepEqual((await d.status()).consent,{local:false,ssh:false});assert.equal(f.safeStorage.calls,0)
 await d.consent('local',true);assert.deepEqual((await f.newStore().status()).consent,{local:true,ssh:false})
 await d.consent('ssh',true);await d.consent('local',false);assert.deepEqual((await f.newStore().status()).consent,{local:false,ssh:true})
 f.safeStorage.selected='basic_text';const id=d.bind(1,ssh);assert.equal((await d.put(1,id,0,'secret-text',null,null)).code,'unavailable')
 f.safeStorage.selected='unknown';assert.equal((await d.status()).available,false);f.safeStorage.selected='gnome_libsecret'
 assert.equal((await d.put(1,id,0,'secret-text',null,null)).ok,true)
 await writeFile(join(f.dir,'preferences.json'),'{invalid');assert.deepEqual((await d.status()).consent,{local:false,ssh:false})
 await writeFile(join(f.dir,'preferences.json'),JSON.stringify({formatVersion:99,local:true,ssh:true}));assert.equal((await d.consent('local',true)).ok,false)
})
test('S1/S2 records persist, encrypt metadata/content, same path distinct, empty Unicode and exact newline',async t=>{
 const f=await fixture(t), d=f.store;await d.consent('local',true);await d.consent('ssh',true)
 const id=d.bind(1,local), id2=d.bind(2,local), id3=d.bind(3,ssh)
 for (const [owner,uuid,text] of [[1,id,'secret-text\r\n😀 '],[2,id2,''],[3,id3,'remote']]) assert.equal((await d.put(owner,uuid,0,text,null,null)).ok,true)
 const next=f.newStore();const list=await next.list();assert.equal(list.items.length,3);assert.ok(list.items.every(x=>!('text'in x)))
 assert.equal((await next.open(id,1)).entry.text,'secret-text\r\n😀 ');assert.equal((await next.open(id2,1)).entry.text,'')
 for (const filename of await readdir(join(f.dir,'records'))){const buf=await readFile(join(f.dir,'records',filename));for (const marker of ['secret-filename','secret-host','secret-text'])assert.equal(buf.includes(marker),false)}
})
test('S3 size and quota, failure preserves old version, corrupted and symlink not followed',async t=>{
 const f=await fixture(t),d=f.store;await d.consent('local',true);const id=d.bind(1,local)
 assert.equal((await d.put(1,id,0,'x'.repeat(C.maxTextBytes+1),null,null)).code,'too-large')
 assert.equal((await d.put(1,id,0,'é'.repeat(C.maxTextBytes/2),null,null)).ok,true)
 const oldSize=(await d.status()).bytes;assert.equal((await d.put(1,id,1,'small',null,null)).ok,true);assert.ok((await d.status()).bytes<oldSize)
 d.write=async()=>{throw Object.assign(new Error('private-path'),{code:'ENOSPC'})}
 const result=await d.put(1,id,2,'new',null,null);assert.equal(result.code,'io');assert.equal(result.error.includes('private-path'),false)
 assert.equal((await d.open(id,2)).entry.text,'small')
 const id2=d.bind(1,local);const fake=join(f.dir,'records',id2+'.draft');await writeFile(fake,'x');await truncate(fake,C.maxProfileBytes)
 const id3=d.bind(1,local);assert.equal((await d.put(1,id3,0,'small',null,null)).code,'quota')
 await rm(fake);await writeFile(fake,'bad');assert.equal((await d.list()).items.find(x=>x.id===id2).error,'unreadable')
 await rm(fake);await symlink(join(f.dir,'preferences.json'),fake);assert.equal((await d.remove(id2,null,{unreadable:true})).ok,false)
})
test('S4 stale put after deletion, concurrent owners, disabled kind prevents put',async t=>{
 const f=await fixture(t),d=f.store;await d.consent('local',true);const id=d.bind(1,local);await d.put(1,id,0,'one',null,null)
 const other=f.newStore();assert.equal((await other.claim(2,id,1,local)).ok,true)
 const res=await Promise.all([d.put(1,id,1,'two',null,null),other.put(2,id,1,'three',null,null)])
 assert.equal(res.filter(x=>x.ok).length,1);assert.ok(['busy','stale'].includes(res.find(x=>!x.ok).code))
 const record=await d.open(id,2);assert.equal(record.ok,true)
 assert.equal((await d.remove(id,1)).code,'stale')
 assert.equal((await d.remove(id,2)).ok,true);assert.equal((await d.put(1,id,2,'late',null,null)).code,'stale')
 const id2=d.bind(1,local);await d.consent('local',false);assert.equal((await d.put(1,id2,0,'new',null,null)).code,'disabled')
})
test('L1-L4 warn exactly at 27d, defer late warning, stale warning, no silent deletion on unavailable backend',async t=>{
 const f=await fixture(t),d=f.store;await d.consent('local',true);const id=d.bind(1,local);await d.put(1,id,0,'one',null,null)
 f.advance(C.warningMs-1);assert.equal((await d.list()).items[0].warningDue,false);f.advance(1);assert.equal((await d.list()).items[0].warningDue,true)
 await d.warning(id,1);f.advance(C.retentionMs-C.warningMs-1);assert.equal((await d.list()).items.length,1);f.advance(1);assert.equal((await d.list()).items.length,0)
 const id2=d.bind(1,local);await d.put(1,id2,0,'late',null,null);f.advance(40*86400000);assert.equal((await d.list()).items.length,1)
 await d.warning(id2,1);f.advance(C.graceMs-1);assert.equal((await f.newStore().list()).items.length,1)
 f.safeStorage.enabled=false;f.advance(1);assert.equal((await d.list()).items[0].error,'unavailable')
 f.safeStorage.enabled=true;assert.equal((await d.list()).items.length,0)
 const id3=d.bind(1,local);await d.put(1,id3,0,'before',null,null);f.advance(C.warningMs);await d.put(1,id3,1,'after',null,null)
 assert.equal((await d.warning(id3,1)).code,'stale');await d.consent('local',false);assert.equal((await d.open(id3,2)).entry.text,'after')
})

test('C5/C6 staged window disposal only applies matching granted request and leaves records on veto',async t=>{
 const f=await fixture(t),d=f.store;await d.consent('local',true);const id=d.bind(1,local);await d.put(1,id,0,'one',null,null)
 assert.equal(d.stageClose(2,1,[{id,revision:1}]).code,'stale')
 assert.equal(d.stageClose(1,1,[{id,revision:1}]).ok,true)
 await d.finishClose(null);assert.equal((await d.open(id,1)).ok,true)
 d.stageClose(1,2,[{id,revision:1}]);await d.finishClose(3);assert.equal((await d.open(id,1)).ok,true)
 d.stageClose(1,4,[{id,revision:1}]);d.releaseOwner(1);await d.finishClose(4);assert.equal((await d.list()).items.length,0)
})

test('P2 failed encryption preserves old cipher and key rotation rewrites same revision/date',async t=>{
 const f=await fixture(t),d=f.store;await d.consent('local',true);const id=d.bind(1,local);await d.put(1,id,0,'before',null,null)
 const path=join(f.dir,'records',id+'.draft'),before=await readFile(path),old=await d.open(id,1)
 const encrypt=f.safeStorage.encryptStringAsync;f.safeStorage.encryptStringAsync=async()=>{throw Error('private data')}
 assert.equal((await d.put(1,id,1,'after',null,null)).code,'unavailable');assert.deepEqual(await readFile(path),before)
 f.safeStorage.encryptStringAsync=encrypt
 const decrypt=f.safeStorage.decryptStringAsync;f.safeStorage.decryptStringAsync=async buf=>({...await decrypt(buf),shouldReEncrypt:true})
 const reopened=await d.open(id,1)
 assert.equal(reopened.entry.savedAt,old.entry.savedAt);assert.equal(reopened.entry.revision,1);assert.notDeepEqual(await readFile(path),before)
})
