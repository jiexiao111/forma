import {pageBinding} from './addresses.mjs'
import { Failure } from './failure.mjs'
import { savePageProject, markConnected, isArchived, isTransientConnectionError, setSessionArchived, verifyHistory } from './session-binding.mjs'
import { commentRequest } from './comments.mjs'
import { commentProbe, commentReady } from './comment-sidebar.mjs'
import { detectSidebar } from './sidebar-session.mjs'
import {browserAction,sessionFolder,listingId} from './folder-browser.mjs'

const obsolete=()=>new Failure('此页面对应的会话已解绑，请从 Forma 菜单重新打开文档。',410)
const stale=()=>new Failure('此页面与所选会话不一致，请重新打开会话菜单。',409)
const operations=new Set(['session','bindoptions','bindsession','reconnect','openincodex',
  'sessionarchive','unbind'])

// Recovery is owned by the failed connection. Replacing that connection
// (e.g. on archive, manual reconnect or rebind) discards its retry budget.
const retries=new WeakMap()
const delays=[1500,3000,6000]

export function restoreFailure(status,previous,binding,error) {
  const count=retries.get(previous)?.count ?? 0
  if (binding && (error.code==='CWD_CHANGED' || isTransientConnectionError(error)) && count<delays.length) {
    retries.set(status,{binding,count:count+1,at:Date.now()+delays[count]})
    status.retrying=true
  }
  return status
}

// Restore a background page after restart without activating it or changing
// task recency. A failed verification cannot borrow another page's status.
async function checkPage(app,view,key,id) {
  const binding=view.task.data.sessions.find(s=>s.id===id)
  if (!binding) throw obsolete()
  const previous=view.connections.get(id)
  const valid=()=>view.task.data.current!==id && app.addresses.threads.get(key)===id &&
    view.task.data.sessions.includes(binding) && view.connections.get(id)===previous
  let verified
  try {
    if (app.bridge.isArchived) {
      const archived=await isArchived(app.bridge,id)
      if (!valid()) return
      if (archived) {
        setSessionArchived(app.bridge,view,binding,true)
        return
      }
    }
    verified=await verifyHistory(app.bridge,view.task,binding)
    if (valid()) savePageProject(app.bridge,view,binding,verified.project)
  } catch (error) {
    if (valid()) {
      const status=error.code==='DELETED' ? {status:'deleted',busy:false,message:'原会话已删除。'}
        : {status:'offline',busy:false,message:'暂时无法核对这条会话，请重新连接。'}
      view.connections.set(id,restoreFailure(status,previous,binding,error))
    }
    return
  }
  if (!valid()) {
    if (!view.task.data.sessions.some(s=>s.id===id) || view.connections.get(id)?.status==='archived') {
      app.bridge.forget?.(id)
    }
    return
  }
  markConnected(view,binding,verified)
}

export async function readPage(app,view,key,visible,displayed) {
  if (view.local) return app.state(view)
  const page=pageBinding(app,view,key), id=page.threadId
  if (view.source) {
    if (visible && view.selectedRoot) app.visible(view.source,id)
    else if (visible && id) view.source.seenPages.set(id,Date.now())
    return app.state(view,page)
  }
  if (visible) app.visible(view,id)
  // Let the existing visible page poll drive recovery. No timers, 'open'
  // or user-initiated 'reconnect' operations may select a different chat.
  const current=id===view.task.data.current
  const retry=visible && id && !view.connecting && retries.get(view.connectionFor(id))
  const due=retry && Date.now()>=retry.at && retry.binding.id===id &&
    view.task.data.sessions.includes(retry.binding)
  if (current && due) app.resumePage(view,id)
  if (id && !current && (!view.connections.has(id) || due)) {
    let check=view.checking.get(id)
    if (!check) {
      check=checkPage(app,view,key,id).finally(()=>view.checking.delete(id))
      view.checking.set(id,check)
    }
    await check
  }
  const state=app.state(view,pageBinding(app,view,key))
  // The editor can retain unsaved input when the service has already
  // switched. Only the visible page reporting the target confirms it.
  if (visible && id && view.showDocument?.threadId===id) {
    if (state.id===view.showDocument.id && displayed!==state.id) state.showDocument=true
    else delete view.showDocument
  }
  const probe=visible && page.pinned && commentProbe(view,key)
  if (probe && state.session.status==='connected') state.commentProbe=probe
  return state
}

function checkTarget(view,page,op,body) {
  const restore=op==='session' && body.action==='restore'
  const create=op==='session' && body.action==='new' && body.currentId===null &&
    body.threadId===undefined && ['readonly','ordinary'].includes(body.kind)
  if (page.needsSelection && !restore && !create) throw stale()
  if (restore && !view.task.data.sessions.some(s=>s.id===body.threadId)) {
    throw new Failure('只能恢复当前任务曾使用的会话。',403)
  }
  if (body.documentId!==view.doc.id ||
      (body.currentId!==undefined && body.currentId!==page.threadId)) throw stale()
  if (op==='unbind' || op==='sessionarchive') {
    const current=body.threadId===page.threadId
    if (!page.threadId || body.currentId!==page.threadId ||
        (body.target ?? 'current')!==(current ? 'current' : 'history') ||
        !view.task.data.sessions.some(s=>s.id===body.threadId)) throw stale()
    if (op==='sessionarchive' && body.archived) {
      const target=view.connectionFor(body.threadId)
      if (target.busy) throw new Failure('会话正在处理请求，请在完成后归档。',409)
      if (target.status==='archived') throw stale()
    }
  }
  if (restore && body.threadId===page.threadId) throw stale()
  return restore
}

export async function requestFromPage(app,view,key,op,body) {
  if (op.startsWith('comment')) {
    const page=view.local || view.source ? {} : pageBinding(app,view,key)
    if (op==='commentready') return commentReady(view,key,page,body)
    return commentRequest(app,view,key,page,op,body)
  }
  if (view.local) return app.request(view,op,body)
  const page=pageBinding(app,view,key)
  const archived=page.threadId && view.connectionFor(page.threadId).status==='archived'
  if (archived && !['sessionarchive','sessionlabels','session','unbind','save','returnfolder'].includes(op)) {
    throw new Failure('会话已归档，请先取消归档。',409)
  }
  if (view.source) {
    if (op==='sessiondetect') throw stale()
    if (view.selectedRoot && op==='sessionarchive') {
      checkTarget(view,page,op,body)
      if (body.threadId!==page.threadId || body.listingId!==listingId(view)) throw stale()
      const result=await app.request(view.source,op,{...body,documentId:view.source.doc.id},key)
      return {...result,session:app.sessionState(view,page)}
    }
    const result=await app.request(view,op,body,key)
    if (result?.session && op!=='returnfolder') result.session=app.sessionState(view.source.browsers.get(key) ?? view.source,page)
    return result
  }
  if (op==='sessiondetect') {
    const {listingId:selection,...request}=body
    if (selection!==listingId(view)) return {matched:false,reason:'stale'}
    return detectSidebar(app,view,key,page,request)
  }
  if (op==='session' && body.action==='restore' && sessionFolder(view,page) &&
      !view.task.data.sessions.some(s=>s.id===body.threadId)) {
    if (body.listingId!==listingId(view)) throw stale()
    return browserAction(app,view,key,op,body)
  }
  let restore=false
  if (operations.has(op)) {
    restore=checkTarget(view,page,op,body)
    if (restore || archived && op==='session' && body.action==='new') {
      // The destination is explicit and connect() verifies it again. Do
      // not activate the source merely to switch away from it.
      body={...body,currentId:view.task.data.current ?? null}
    } else if (op!=='sessionarchive' && page.threadId && page.threadId!==view.task.data.current) {
      // Archiving is scoped to the named row, even on a background page.
      if (op==='bindsession') throw stale()
      await app.connect(view,'restore',{chosen:page.threadId})
      if (view.task.data.current!==page.threadId) throw stale()
      checkTarget(view,pageBinding(app,view,key),op,body)
    }
  }
  const result=await app.request(view,op,body,key)
  if (!result?.session) return result
  if (['select','create','taskopen'].includes(op) && app.addresses.owners.get(key)!==view.task.id) {
    const target=app.resolveView(key)
    if (pageBinding(app,target,key).threadId!==page.threadId || target.doc.id!==result.id) throw stale()
    result.session=app.sessionState(target,page)
    return result
  }
  if (restore && app.notify && result.session.currentId===body.threadId) {
    result.browserUrl=view.urlFor(body.threadId)
  }
  if (op==='unbind' && body.threadId===page.threadId) {
    // Only the initiating page can continue on the task address. Other
    // copies of the revoked session URL must stop sending requests.
    if (page.pinned && !result.session.currentId) result.detachedPath=new URL(view.urlFor(null)).pathname
    return result
  }
  // save/select/decide and session mutations can all return a full state.
  // Keep the destination link, but never paint it as the source's identity.
  if (page.pinned && result.id && operations.has(op)) {
    const source=app.resolveView(key)
    return {...app.state(source,pageBinding(app,source,key)),browserUrl:result.browserUrl,openUrl:result.openUrl}
  }
  result.session=app.sessionState(view,pageBinding(app,view,key))
  return result
}
