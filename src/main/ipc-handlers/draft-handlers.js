import { IPC_CHANNELS as I } from '../../shared/ipc-channels.js'
import { DRAFT_CONFIG as C } from '../../shared/draft-config.js'
import { DraftError, draftFailure } from '../draft-protection.js'
import { validDraftId,validRevision,normalizeResource } from '../draft-store.js'
const pair = (p,allowNull=false) => p && validDraftId(p.id) && (validRevision(p.revision)||allowNull&&p.revision===null)
export function registerDraftHandlers(ipcMain,{draftStore:store,getWindow,getCloseRequestId,ptyManager,sshSessionRegistry,sshStore}) {
  const watched=new WeakSet()
  const handler=(channel,fn)=>ipcMain.handle(channel,async(event,input)=>{
    try {
      const wc=getWindow()?.webContents
      if(!wc||event.sender!==wc||!event.senderFrame||event.senderFrame!==wc.mainFrame)throw new DraftError('invalid')
      if(!watched.has(wc)){
        watched.add(wc)
        const owner = wc.id
        wc.once('destroyed', () => store.releaseOwner(owner))
        wc.on('render-process-gone', () => store.releaseOwner(owner))
      }
      return await fn(wc,input)
    }catch(e){return draftFailure(e)}
  })
  const validateProfile = async identity => {
    const profile = (await sshStore.loadConnections()).find(c => c.id === identity.connectionId)
    if (!profile || profile.host !== identity.host || profile.user !== identity.user ||
        Number(profile.port || 22) !== identity.port) throw new DraftError('stale')
  }
  const context=async(wc,input)=>{
    if(!input||!['local','ssh'].includes(input.kind)||!Number.isSafeInteger(input.pid)||input.pid<=0)throw new DraftError('invalid')
    const session=ptyManager.sessions.get(input.pid)
    if(!session||session.webContents!==wc||Boolean(session.isSsh)!==(input.kind==='ssh'))throw new DraftError('stale')
    if(input.kind==='local')return normalizeResource({kind:'local',path:input.path})
    const live=sshSessionRegistry.get(input.pid)
    const actual=live?.draftIdentity
    if(!actual||!live.fsProvider)throw new DraftError('stale')
    await validateProfile(actual)
    if(sshSessionRegistry.get(input.pid)!==live)throw new DraftError('stale')
    return normalizeResource({kind:'ssh',path:input.path,...actual})
  }
  handler(I.DRAFT_STATUS,()=>store.status())
  handler(I.DRAFT_CONSENT,(_,x)=>store.consent(x?.kind,x?.enabled))
  handler(I.DRAFT_BIND,async(wc,x)=>{
    let resource
    let documentId = null
    if (x?.documentId !== undefined) {
      if (!validDraftId(x.documentId) || Object.keys(x).length !== 1) throw new DraftError('invalid')
      documentId = x.documentId
      resource = store.documentResource(wc.id, documentId)
    } else {
      resource = await context(wc, x)
    }
    const status = await store.status()
    if (!status.ok) return status
    if (!status.consent[resource.kind]) throw new DraftError('disabled')
    if (!status.available) throw new DraftError('unavailable')
    // A disconnected editor can renew its draft, but cannot adopt a changed profile.
    if (documentId !== null && resource.kind === 'ssh') await validateProfile(resource)
    return store.bindDocument(wc.id, resource, documentId)
  })
  handler(I.DRAFT_CONTEXT,async(wc,x)=>({ok:true,resource:await context(wc,x)}))
  handler(I.DRAFT_CLAIM,async(wc,x)=>{
    if (!pair(x) || (x.documentId != null && !validDraftId(x.documentId))) throw new DraftError('invalid')
    return store.claimDocument(wc.id, x.id, x.revision, await context(wc, x), x.documentId ?? null)
  })
  handler(I.DRAFT_RELEASE, (wc, x) => {
    if (x?.documentId !== undefined) {
      if (!validDraftId(x.documentId) || Object.keys(x).length !== 1) throw new DraftError('invalid')
      return store.releaseDocument(wc.id, x.documentId)
    }
    if (!validDraftId(x?.id)) throw new DraftError('invalid')
    return store.releaseBinding(wc.id, x.id)
  })
  handler(I.DRAFT_PUT,(wc,x)=>{
    if(!x||!validDraftId(x.id)||!(x.revision===0||validRevision(x.revision)))throw new DraftError('invalid')
    return store.put(wc.id,x.id,x.revision,x.text,x.baseDigest,x.baseMtime)
  })
  handler(I.DRAFT_LIST,()=>store.list())
  handler(I.DRAFT_OPEN,(_,x)=>{if(!pair(x))throw new DraftError('invalid');return store.open(x.id,x.revision)})
  handler(I.DRAFT_REMOVE,async(wc,x)=>{
    if(!Array.isArray(x)||x.length>C.maxBatch||!x.every(p=>pair(p,true)||p?.owned===true&&validDraftId(p.id)&&p.revision===0))throw new DraftError('invalid')
    const results=[]
    for(const p of x) results.push({id:p.id,...await store.remove(p.id,p.revision,{owner:p.owned===true?wc.id:null,unreadable:p.unreadable===true})})
    return {ok:true,results}
  })
  handler(I.DRAFT_STAGE_CLOSE,(wc,x)=>{
    if (!x || !Number.isSafeInteger(x.requestId) || x.requestId <= 0 ||
        x.requestId !== getCloseRequestId?.() || !Array.isArray(x.items) ||
        x.items.length > C.maxBatch || !x.items.every(p => pair(p))) throw new DraftError('invalid')
    const offset = x.offset ?? 0
    const total = x.total ?? x.items.length
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(total) ||
        total < 0 || total > C.maxProfileBytes || offset + x.items.length > total) throw new DraftError('invalid')
    return store.stageClose(wc.id, x.requestId, x.items, { offset, total })
  })
  handler(I.DRAFT_WARNING,async(_,x)=>{
    if(!Array.isArray(x)||x.length>C.maxBatch||!x.every(p=>pair(p)))throw new DraftError('invalid')
    const results=[]
    for(const p of x)results.push({id:p.id,...await store.warning(p.id,p.revision)})
    return {ok:true,results}
  })
}
