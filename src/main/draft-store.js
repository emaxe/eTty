import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { lstat, readFile, readdir, unlink, realpath } from 'node:fs/promises'
import { join, resolve, posix, win32 } from 'node:path'
import { atomicWrite } from './backup/import-journal.js'
import { DraftProtection, DraftError, draftFailure } from './draft-protection.js'
import { changeDraftPreference, emptyConsent, readDraftPreferences, safeDirectory } from './draft-preferences.js'
import { DRAFT_CONFIG as C } from '../shared/draft-config.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const validDraftId = id => typeof id === 'string' && UUID.test(id)
export const validRevision = revision => Number.isSafeInteger(revision) && revision > 0
const validTimestamp = n => Number.isSafeInteger(n) && n >= 0
const hash = /^[0-9a-f]{64}$/
const validString = (s, max = C.maxPath) => typeof s === 'string' && s.length > 0 && s.length <= max && !s.includes('\0')
export function normalizeResource(value, platform = process.platform) {
  if (!value || !validString(value.path) || !['local','ssh'].includes(value.kind)) throw new DraftError('invalid')
  const paths = value.kind === 'ssh' ? posix : platform === 'win32' ? win32 : posix
  if (!paths.isAbsolute(value.path)) throw new DraftError('invalid')
  const result = {kind:value.kind,path:paths.normalize(value.path)}
  if (value.kind === 'ssh') {
    if (![value.connectionId,value.host,value.user].every(s => validString(s,1024)) || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new DraftError('invalid')
    Object.assign(result,{connectionId:value.connectionId,host:value.host,user:value.user,port:value.port})
  }
  return result
}
const sameResource = (a,b) => JSON.stringify(a) === JSON.stringify(b)
function validateContent(text,baseDigest,baseMtime) {
  if (typeof text !== 'string' || (baseDigest !== null && (typeof baseDigest !== 'string' || !hash.test(baseDigest))) ||
    (baseMtime !== null && (!Number.isFinite(baseMtime) || baseMtime < 0))) throw new DraftError('invalid')
  if (Buffer.byteLength(text,'utf8') > C.maxTextBytes) throw new DraftError('too-large')
}
function metadata(record) {
  const {text,...meta}=record
  return {...meta, expiresAt: Math.max(meta.savedAt+C.retentionMs,meta.warningShownAt===null?0:meta.warningShownAt+C.graceMs)}
}
function validateRecord(value,id,platform) {
  if (!value || value.formatVersion !== 1 || value.id !== id || !validRevision(value.revision) || !validTimestamp(value.savedAt) ||
    (value.warningShownAt !== null && (!validTimestamp(value.warningShownAt) || value.warningShownAt < value.savedAt))) throw new DraftError('unreadable')
  validateContent(value.text,value.baseDigest,value.baseMtime)
  return {formatVersion:1,id,revision:value.revision,resource:normalizeResource(value.resource,platform),text:value.text,
    baseDigest:value.baseDigest,baseMtime:value.baseMtime,savedAt:value.savedAt,warningShownAt:value.warningShownAt}
}

// Loopback socket is an OS-released exclusive lease. It serves no data. A port
// collision fails closed ("busy"), never permits concurrent writes or stale stealing.
// A process crash releases the socket automatically; no stale lockfile recovery race.
async function withProfileLease(dir,operation) {
  const absolute = resolve(dir)
  // Resolve aliases when the directory exists; otherwise canonicalize the existing parent.
  const canonical = await realpath(absolute).catch(async () => {
    const parent = resolve(absolute,'..')
    const grand = resolve(parent,'..')
    return join(await realpath(grand),absolute.slice(grand.length+1))
  })
  const port = 49152 + createHash('sha256').update(canonical).digest().readUInt16BE(0) % 16383
  const server = createServer(socket => socket.destroy())
  await new Promise((yes,no) => { server.once('error',()=>no(new DraftError('busy'))); server.listen({host:'127.0.0.1',port,exclusive:true},yes) })
  try { return await operation() } finally { await new Promise(yes=>server.close(yes)) }
}

export class DraftStore {
  constructor({ dir, safeStorage, platform = process.platform, now = Date.now, lease = withProfileLease, write = atomicWrite }) {
    this.dir=dir; this.records=join(dir,'records'); this.platform=platform; this.now=now; this.lease=lease; this.write=write
    this.protection=new DraftProtection({safeStorage,platform}); this.queue=Promise.resolve(); this.bindings=new Map()
    this.documents = new Map()
    this.disabling = new Set(); this.stagedClose=null
  }
  serial(operation) {
    const result=this.queue.then(()=>this.lease(this.dir,async()=> {
      // Reject a symlink at the profile's eTty directory as well as the owned paths.
      await safeDirectory(resolve(this.dir,'..'))
      return operation()
    })).catch(draftFailure)
    this.queue=result.then(()=>undefined)
    return result
  }
  async _entries() {
    if (!await safeDirectory(this.dir) || !await safeDirectory(this.records)) return []
    const entries=[]
    for (const file of await readdir(this.records,{withFileTypes:true})) {
      if(/^([0-9a-f-]{36})\.draft\.([0-9a-f-]{36})\.tmp$/i.test(file.name)){
        const parts=file.name.split('.');if(validDraftId(parts[0])&&validDraftId(parts[2])&&file.isFile())await unlink(join(this.records,file.name)).catch(()=>{})
        continue
      }
      const id=file.name.slice(0,-6)
      if (!file.name.endsWith('.draft') || !validDraftId(id)) continue
      const info=await lstat(join(this.records,file.name))
      entries.push({id,size:info.isFile()?info.size:0,safe:info.isFile()&&!info.isSymbolicLink()})
    }
    return entries
  }
  async _read(id) {
    if (!validDraftId(id)) throw new DraftError('invalid')
    if (!await safeDirectory(this.dir) || !await safeDirectory(this.records)) throw new DraftError('stale')
    const file=join(this.records,id+'.draft')
    const info=await lstat(file).catch(err=>{if(err.code==='ENOENT') throw new DraftError('stale');throw err})
    if (!info.isFile() || info.isSymbolicLink() || info.size>C.maxRecordBytes) throw new DraftError('unreadable')
    const {result,shouldReEncrypt}=await this.protection.decrypt(await readFile(file))
    let record
    try { record=validateRecord(JSON.parse(result),id,this.platform) } catch { throw new DraftError('unreadable') }
    if (shouldReEncrypt) {
      // Best effort: identical revision/time; never discard the existing ciphertext.
      try { await this._write(record) } catch {}
    }
    return record
  }
  async _write(record) {
    const cipher=await this.protection.encrypt(JSON.stringify(record))
    if (!Buffer.isBuffer(cipher) || cipher.length>C.maxRecordBytes) throw new DraftError('too-large')
    const entries=await this._entries()
    const previous=entries.find(x=>x.id===record.id)
    if (previous && !previous.safe) throw new DraftError('unreadable')
    if (entries.reduce((sum,x)=>sum+x.size,0)-(previous?.size||0)+cipher.length>C.maxProfileBytes) throw new DraftError('quota')
    await safeDirectory(this.dir,true); await safeDirectory(this.records,true)
    await this.write(join(this.records,record.id+'.draft'),cipher)
  }
  status() { return this.serial(async()=>{
    const {consent}=await readDraftPreferences(this.dir);const entries=await this._entries()
    const available=consent.local||consent.ssh||entries.length?await this.protection.available():null
    return {ok:true,consent,available,bytes:entries.reduce((sum,x)=>sum+x.size,0),limit:C.maxProfileBytes,count:entries.length}
  }) }
  consent(kind,enabled) {
    if (!['local','ssh'].includes(kind)||typeof enabled!=='boolean') return Promise.resolve(draftFailure(new DraftError('invalid')))
    if(!enabled) this.disabling.add(kind)
    return this.serial(async()=>{
      const consent=await changeDraftPreference(this.dir,kind,enabled)
      return {ok:true, consent,available:enabled?await this.protection.available():null}
    }).finally(()=>this.disabling.delete(kind))
  }
  bind(owner,resource) {
    resource=normalizeResource(resource,this.platform)
    const id=randomUUID()
    this.bindings.set(id,{owner,resource,created:true})
    return id
  }
  // Document capabilities outlive the currently saved draft. They are issued only
  // after the main process has verified the live resource and cannot be retargeted.
  documentResource(owner, documentId) {
    const document = this.documents.get(documentId)
    if (!document || document.owner !== owner) throw new DraftError('stale')
    return { ...document.resource }
  }
  bindDocument(owner, resource, documentId = null) {
    resource = normalizeResource(resource, this.platform)
    if (documentId !== null) {
      if (!sameResource(this.documentResource(owner, documentId), resource)) throw new DraftError('stale')
    } else {
      documentId = randomUUID()
      this.documents.set(documentId, { owner, resource })
    }
    return { ok: true, id: this.bind(owner, resource), documentId, resource: { ...resource } }
  }
  async claimDocument(owner, id, revision, resource, documentId = null) {
    resource = normalizeResource(resource, this.platform)
    if (documentId !== null && !sameResource(this.documentResource(owner, documentId), resource)) {
      throw new DraftError('stale')
    }
    const result = await this.claim(owner, id, revision, resource)
    if (!result.ok) return result
    if (documentId === null) {
      documentId = randomUUID()
      this.documents.set(documentId, { owner, resource })
    }
    return { ...result, documentId }
  }
  releaseDocument(owner, documentId) {
    const document = this.documents.get(documentId)
    if (!document || document.owner !== owner) return draftFailure(new DraftError('stale'))
    this.documents.delete(documentId)
    return { ok: true }
  }
  claim(owner,id,revision,resource) { return this.serial(async()=>{
    if(!validDraftId(id)||!validRevision(revision)) throw new DraftError('invalid')
    const record=await this._read(id)
    const current=this.bindings.get(id)
    if ((current && current.owner!==owner) || record.revision!==revision || !sameResource(record.resource,normalizeResource(resource,this.platform))) throw new DraftError('stale')
    this.bindings.set(id,{owner,resource:record.resource,created:false})
    return {ok:true,entry:metadata(record)}
  }) }
  put(owner,id,revision,text,baseDigest,baseMtime) {
    try {validateContent(text,baseDigest,baseMtime)} catch(e){return Promise.resolve(draftFailure(e))}
    const binding=this.bindings.get(id)
    if(!binding||binding.owner!==owner) return Promise.resolve(draftFailure(new DraftError('stale')))
    if(this.disabling.has(binding.resource.kind)) return Promise.resolve(draftFailure(new DraftError('disabled')))
    return this.serial(async()=>{
      if(this.bindings.get(id)!==binding) throw new DraftError('stale')
      const {consent}=await readDraftPreferences(this.dir)
      if(!consent[binding.resource.kind]) throw new DraftError('disabled')
      await this.protection.require()
      let old=null
      try { old=await this._read(id) } catch(e) { if(e.code!=='stale') throw e }
      if(old ? old.revision!==revision||!sameResource(old.resource,binding.resource) : revision!==0||!binding.created) throw new DraftError('stale')
      if(old && old.text===text && old.baseDigest===baseDigest && old.baseMtime===baseMtime) return {ok:true,entry:metadata(old)}
      const record={formatVersion:1,id,revision:revision+1,resource:binding.resource,text,baseDigest,baseMtime,savedAt:this.now(),warningShownAt:null}
      await this._write(record);binding.created=false
      return {ok:true,entry:metadata(record)}
    })
  }
  list() { return this.serial(async()=>{
    const entries=await this._entries(), items=[]
    if(!entries.length)return {ok:true,items}
    if(!await this.protection.available())return {ok:true,items:entries.map(({id,size})=>({id,revision:null,size,error:'unavailable'}))}
    for (const entry of entries) {
      try {
        const rec=await this._read(entry.id)
        const meta=metadata(rec)
        if(rec.warningShownAt!==null && this.now()>=meta.expiresAt && this.now()>=rec.warningShownAt) {
          try {await unlink(join(this.records,entry.id+'.draft'));this.bindings.delete(entry.id);continue} catch {meta.error='io'}
        }
        items.push({...meta,size:entry.size,warningDue:rec.warningShownAt===null && this.now()>=rec.savedAt+C.warningMs})
      } catch(e) { items.push({id:entry.id,revision:null,size:entry.size,error:e.code||'io'}) }
    }
    items.sort((a,b)=>(b.savedAt||0)-(a.savedAt||0))
    return {ok:true,items}
  }) }
  open(id,revision) { return this.serial(async()=>{
    const entry=await this._read(id)
    if(entry.revision!==revision)throw new DraftError('stale')
    return {ok:true,entry:{...metadata(entry),text:entry.text}}
  }) }
  remove(id,revision,{owner=null,unreadable=false}={}) { return this.serial(async()=>{
    if (!validDraftId(id)) throw new DraftError('invalid')
    if(owner!==null && this.bindings.get(id)?.owner!==owner)throw new DraftError('stale')
    let rec
    try{rec=await this._read(id)}catch(e){
      if(e.code==='stale' && owner!==null && this.bindings.get(id)?.created && revision===0){this.bindings.delete(id);return {ok:true}}
      if(!unreadable||revision!==null||!['unreadable','unavailable'].includes(e.code))throw e
    }
    if(rec && rec.revision!==revision)throw new DraftError('stale')
    const file=join(this.records,id+'.draft')
    const info=await lstat(file)
    if(!info.isFile()||info.isSymbolicLink())throw new DraftError('unreadable')
    await unlink(file);this.bindings.delete(id)
    return {ok:true}
  }) }
  warning(id,revision) { return this.serial(async()=>{
    const rec=await this._read(id)
    const now=this.now()
    if(rec.revision!==revision||now<rec.savedAt+C.warningMs)throw new DraftError('stale')
    if(rec.warningShownAt===null){rec.warningShownAt=now;await this._write(rec)}
    return {ok:true,entry:metadata(rec)}
  }) }
  stageClose(owner, requestId, items, { offset = 0, total = items.length } = {}) {
    if (offset === 0) this.stagedClose = { owner, requestId, total, items: [], ids: new Set(), complete: false }
    const staged = this.stagedClose
    if (!staged || staged.owner !== owner || staged.requestId !== requestId ||
        staged.total !== total || staged.items.length !== offset || staged.complete ||
        offset + items.length > total || (!items.length && total !== 0)) {
      return draftFailure(new DraftError('stale'))
    }
    const requested = new Set()
    for (const { id } of items) {
      if (this.bindings.get(id)?.owner !== owner || staged.ids.has(id) || requested.has(id)) {
        this.stagedClose = null
        return draftFailure(new DraftError('stale'))
      }
      requested.add(id)
    }
    for (const { id, revision } of items) {
      staged.ids.add(id)
      staged.items.push({ id, revision })
    }
    staged.complete = staged.items.length === total
    return { ok: true, complete: staged.complete }
  }
  async finishClose(requestId){
    const staged=this.stagedClose;this.stagedClose=null
    if (!staged || staged.requestId !== requestId || !staged.complete) return
    for(const p of staged.items)await this.remove(p.id,p.revision)
  }
  releaseBinding(owner,id){
    const binding=this.bindings.get(id)
    if(!binding||binding.owner!==owner)return draftFailure(new DraftError('stale'))
    this.bindings.delete(id);return {ok:true}
  }
  releaseOwner(owner) {
    for (const [id, binding] of this.bindings) if (binding.owner === owner) this.bindings.delete(id)
    for (const [id, document] of this.documents) if (document.owner === owner) this.documents.delete(id)
  }
  drain() { return this.queue }
}
