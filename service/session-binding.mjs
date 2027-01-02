import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { Failure, isOrdinary, sessionKind } from './library.mjs'
import { folderParent } from './recent-folders.mjs'

const date = new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const expired = () => new Failure('任务或会话已变化，请重新选择会话。',409)
const temporary = new Set(['BUSY','ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','CODEX_UNAVAILABLE'])

export function isTransientConnectionError(error) {
  return temporary.has(error?.code) && error.retryable!==false
}

function checkSelection(view, selection) {
  if (!selection || view.bindingChoices!==selection || view.doc!==selection.doc ||
      view.workspace.folder!==selection.folder || view.task.data.current!==selection.current ||
      view.task.workspace?.closed || selection.until<Date.now()) throw expired()
}

function list(bridge,task,options) {
  return bridge.listThreads({...options,cwd:task.cwd,
    readonlyIds:task.data.unlinkedReadonly?.map(s=>s.id) ?? []})
}

// Keep Codex IDs, paths and pagination tokens on the service side. A key
// selects one row from this task's most recent search, never an arbitrary ID.
export async function bindOptions(app,view,{documentId,query='',cursor}) {
  if (!documentId || view.connecting || !app.bridge.listThreads ||
      typeof query!=='string' || query.length>200) throw expired()
  const {task,doc}=view
  query=query.trim()
  let choices=view.bindingChoices
  if (cursor) {
    checkSelection(view,choices)
    if (choices.next!==cursor || query!==choices.query) throw expired()
  } else {
    choices=view.bindingChoices={query,doc,folder:view.workspace.folder,current:task.data.current,
      until:Date.now()+10*60*1000,keys:new Map(),ids:new Set()}
  }
  checkSelection(view,choices)
  let page
  try { page=await list(app.bridge,task,{query,cursor:choices.cursor}) }
  catch { throw new Failure('无法读取会话列表，请检查 Codex 后重试。',503) }
  checkSelection(view,choices)
  const items=[]
  for (const {id,title,project,createdAt,kind} of page.threads) {
    if (!id || choices.ids.has(id) || task.data.sessions.some(s=>s.id===id)) continue
    const other=app.library.ordinaryOwner(id)
    if (!other && app.library.managedBinding(id)) continue
    const board=other && app.library.workbench(id)
    const source=board?.workspace.folder ?? other?.path
    let boundTo=other && (basename(source || '') || other.name || '其他任务')
    if (boundTo===view.workspace.name && source) {
      const parent=folderParent(source,app.recentRoots,app.library)
      if (parent) boundTo=parent+'/'+boundTo
    }
    const key=randomUUID()
    choices.ids.add(id)
    choices.keys.set(key,{id,kind,other,source,boardId:board?.id,selection:board?.workspace.selection})
    const fallback='会话 · '+(createdAt ? date.format(createdAt)+' · ' : '')+id.slice(-4)
    items.push({key,title:title || fallback,project,kind,boundTo})
  }
  choices.cursor=page.nextCursor
  choices.next=page.nextCursor ? randomUUID() : undefined
  return {items,nextCursor:choices.next}
}

export async function verifyOrdinary(bridge,id) {
  if (await bridge.checkOrdinary(id)===false) throw new Failure('无法核对当前任务的会话关联。',409)
}

export async function isArchived(bridge,id,known=false) {
  try { return (await bridge.isArchived?.(id,known)) ?? known }
  catch { return known }
}

// Close only this connection. A successful archive leaves the task, document,
// history order and every other page's connection untouched.
export function setSessionArchived(bridge,view,binding,archived) {
  const {id}=binding
  if (archived) {
    if (view.task.data.current===id) clearTimeout(view.fallback)
    view.watching.delete(id)
    view.seenPages.delete(id)
    view.connections.set(id,{status:'archived',busy:false})
    bridge.forget?.(id)
  }
  view.task.rememberArchive(binding,archived)
  if (!archived) view.connections.delete(id)
}

export async function verifyHistory(bridge,task,session) {
  if (session.archived) throw new Failure('会话已归档，请先取消归档。',409)
  if (session.kind==='ordinary') {
    if (!isOrdinary(task,session.id)) throw expired()
    await verifyOrdinary(bridge,session.id)
    return {session}
  }
  const {id,project,projectTag,desktop}=session
  const mode=await bridge.verify({cwd:task.directoryFor(session),threadId:id,current:false,project,projectTag,desktop,history:true})
  if (mode===false || mode==='observing') throw new Failure('无法确认会话的只读权限。请在 Codex 中检查权限后重试。',403)
  return {session,project:mode?.project,desktopReadOnly:mode?.desktopReadOnly}
}

// Commit only after the caller has rechecked which page owns this verification.
export function savePageProject(bridge,view,binding,project) {
  if (!project) return
  try { view.task.rememberProject(binding,project) }
  catch (error) {
    const {id}=binding
    view.watching.delete(id)
    bridge.forget?.(id)
    const status={status:'offline',busy:false,message:'无法保存会话目录，请重新连接。'}
    view.connections.set(id,status)
    throw error
  }
}

// Verifying a binding does not mean a busy chat has finished. Only the
// next poll can clear that flag. Results from a superseded reader expire.
export function markConnected(view,session,{desktopReadOnly,observing=false}={}) {
  const {id}=session, kind=sessionKind(session)
  const status={status:'connected',kind,busy:view.connections.get(id)?.busy ?? false}
  if (kind==='readonly') {
    const message=observing ? '暂时无法确认 Codex 的写入权限。请在 Codex 中保持只读设置。'
      : desktopReadOnly ? 'Forma 已核对保存的只读设置，只读取回复。' : ''
    Object.assign(status,{message,observing})
    view.watching.set(id,{next:0,until:Date.now()+90000,message,observing})
  }
  view.connections.set(id,status)
}

export function activate(view,session,desktopReadOnly=false) {
  clearTimeout(view.fallback)
  delete view.directoryCheck
  delete view.bindingChoices
  if (!session) {
    view.session={status:'offline',busy:false}
    return
  }
  markConnected(view,session,{desktopReadOnly})
}

async function replacementFor(bridge,task,id) {
  const candidates=task.data.sessions.filter(s=>s.id!==id && !s.archived)
  if (!candidates.length) return
  let active
  try { active=await bridge.activeThreadIds(candidates.map(s=>s.id),{listedOnly:true}) }
  catch { return } // Unknown archive state must not reopen an archived chat.
  for (const session of candidates) {
    if (!active.has(session.id)) continue
    try {
      return await verifyHistory(bridge,task,session)
    } catch { /* Deleted, busy or unverifiable. Try the next eligible chat. */ }
  }
}

// Pick the replacement before the one durable change, including when an
// ordinary chat moves between tasks. Never navigate a background task.
async function removeBinding(app,task,id,commit) {
  const view=app.views.get(task.id)
  if (view?.connecting || !task.data.sessions.some(s=>s.id===id)) throw expired()
  const current=task.data.current, doc=view?.doc, folder=task.workspace?.folder
  const replacing=current===id
  if (view) view.sessionOperation='unbind'
  let replacement
  try {
    if (replacing) replacement=await replacementFor(app.bridge,task,id)
    if (task.data.current!==current || app.views.get(task.id)!==view ||
        doc!==view?.doc || folder!==task.workspace?.folder) throw expired()
    commit(replacement)
  } catch (error) {
    const session=replacement?.session
    if (session && session.kind!=='ordinary' && !view?.watching.has(session.id)) {
      app.bridge.forget?.(session.id)
    }
    throw error
  } finally {
    if (view) view.sessionOperation=undefined
  }
  app.bridge.forget?.(id)
  if (view) {
    view.watching.delete(id)
    view.connections.delete(id)
    view.seenPages.delete(id)
    delete view.bindingChoices
    if (replacing) activate(view,replacement?.session,replacement?.desktopReadOnly)
  } else if (replacement && replacement.session.kind!=='ordinary') {
    app.bridge.forget?.(replacement.session.id)
  }
  app.addresses.revoke(task.id,id)
}

export async function unbindSession(app,view,id) {
  const order=++app.openOrder
  await removeBinding(app,view.task,id,replacement=>{
    if (order!==app.openOrder) throw expired()
    const workspace=replacement && view.workspace.openRecord(order,true)
    app.library.unbind(view.task,id,replacement,workspace)
  })
}

export async function bindSession(app,view,{documentId,threadKey,currentId,transfer}) {
  const choices=view.bindingChoices
  checkSelection(view,choices)
  const selected=choices.keys.get(threadKey)
  if (!documentId || view.connecting || !selected || !!selected.other!==(transfer===true) ||
      currentId!==choices.current) throw expired()
  const {id,kind,other,source}=selected
  const {task}=view
  const {library,bridge}=app
  const checkOwner=(locked=false)=>{
    checkSelection(view,choices)
    if (library.ordinaryOwner(id)!==other || library.managedBinding(id)) throw expired()
    const board=library.workbench(id)
    if (other && (kind!=='ordinary' || !locked && app.views.get(other.id)?.connecting ||
        board?.id!==selected.boardId || board?.workspace.selection!==selected.selection ||
        (board?.workspace.folder ?? other.path)!==source)) throw expired()
  }
  checkOwner()
  const order=++app.openOrder
  view.sessionOperation='bind'
  try {
    // Recheck account visibility and archive status at confirmation time.
    const page=await list(bridge,task,{threadId:id})
    const thread=page.threads.find(s=>s.id===id && s.kind===kind)
    if (!thread) throw new Failure('这条会话已不可用，请重新选择。',409)
    checkOwner()
    let session
    if (kind==='ordinary') {
      await verifyOrdinary(bridge,id)
      session={id,kind,createdAt:thread.createdAt || Date.now(),seen:[]}
    } else if (kind==='readonly') {
      const original=task.data.unlinkedReadonly?.find(s=>s.id===id) ??
        await bridge.originalSession(id,task.cwd)
      if (original?.id!==id || original.kind==='ordinary') throw expired()
      const seen=await bridge.reverify({...original,cwd:task.directoryFor(original),threadId:id})
      session={...original,seen:[...new Set([...(original.seen || []),...seen])]}
    } else throw expired()
    checkOwner()
    const previous=other && library.record(other)
    const commit=replacement=>{
      checkOwner(true)
      if (order!==app.openOrder) throw expired()
      library.bindSession(task,session,{previousTask:previous,workspace:view.workspace.openRecord(order,true),replacement})
    }
    if (previous) await removeBinding(app,previous,id,commit)
    else commit()
    activate(view,session)
  } catch (error) {
    if (kind==='readonly') bridge.forget?.(id)
    if (error instanceof Failure) throw error
    throw new Failure('未能绑定这条会话，已保留原有关联。请检查 Codex 后重试。',503)
  } finally {
    view.sessionOperation=undefined
    if (view.bindingChoices===choices) delete view.bindingChoices
  }
}
