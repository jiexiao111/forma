import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { relative, isAbsolute } from 'node:path'
import { atomicWrite, Failure } from './library.mjs'
import { fileCommentTarget } from './all-files.mjs'
import { waitForSidebar, showSideChat } from './comment-sidebar.mjs'

// Private records live beside document metadata. Never publish comments to
// current.md, the model's working directory, or the Markdown undo history.
const pathFor = doc => doc.metadata + '.comments'
// A pending record can outlive the process. An outstanding queue call cannot.
const inFlight = new Set()
const sending = new WeakSet()
const stale = () => new Failure('评论或文档已变化，请核对最新内容。',409)
const unavailable = () => new Failure('暂时无法核对绑定会话，请在 Codex 中确认连接。评论已保留。',409)
const value = (s,max) => typeof s==='string' && s.length<=max && s.isWellFormed() && !s.includes('\0')

function validate(items) {
  if (!Array.isArray(items) || items.length>200) throw new Failure('每篇最多暂存 200 条评论。')
  const ids=new Set()
  let size=0
  return items.map(item=>{
    const {id,from,to,source,text,note}=item ?? {}
    if (!value(id,64) || !id || ids.has(id) || !Number.isSafeInteger(from) || from<0 ||
        !Number.isSafeInteger(to) || to-from!==source?.length || !value(source,65536) ||
        !value(text,65536) || !source || !text.trim() || !value(note,2000)) throw new Failure('请检查选文和评论长度。')
    ids.add(id)
    size+=source.length+text.length+note.length
    if (size>512000) throw new Failure('评论总长度过大，请缩短选文。')
    return {id,from,to,source,text,note,...(item.detached===true && {detached:true})}
  })
}

function record(doc) {
  try {
    const data=JSON.parse(readFileSync(pathFor(doc),'utf8'))
    if (!Number.isSafeInteger(data.revision) || data.revision<1) throw Error()
    return {...data,items:validate(data.items)}
  } catch (error) {
    if (error.code==='ENOENT') return {revision:0,items:[]}
    throw new Failure('暂时无法读取评论，请检查本地数据。',503)
  }
}

function publicState({revision,items,pending}) {
  return {revision,items,...(pending && {pending:pending.target===pending.parent ? '主聊' : '侧聊'})}
}

export function pageComments(doc) {
  if (doc.empty || !doc.metadata) return
  try { return publicState(record(doc)) }
  catch (error) { return {error:error.message} }
}

function commit(doc,revision,items,pending) {
  const next={revision:revision+1,items,pending}
  atomicWrite(pathFor(doc),JSON.stringify(next),0o600,()=>{
    if (record(doc).revision!==revision) throw stale()
  })
  return publicState(next)
}

function message({doc,workspace},items,side) {
  const name=workspace.bound ? relative(workspace.folder,doc.path) : doc.name
  if (!name || isAbsolute(name) || name==='..' || name.startsWith('../')) throw stale()
  const instruction=side
    ? '只在本侧聊回复修改方案和对应原文，不写文件、不直接送审。由用户决定是否转交主聊。'
    : '请通过 Forma 提交修改建议，保留原文待审。版本由文档标识和正文共同确定。'+
      '只读主聊若 current.md 的 VERSION 与下方一致，即已定位本篇，核对选文后直接按工作副本提交 diff，无需另查路径。'+
      '否则按指定路径重新核对，不要套用到其他文档，无法唯一定位时先询问。'
  const rows=items.map(({text,note,from,to,source,detached},index)=>{
    const exact=!detached && doc.sources.get(doc.synced)?.slice(from,to)===source
    const range=exact ? 'Markdown UTF-16 范围 ['+from+', '+to+')' : '原文已变化，需重新定位'
    return (index+1)+'. '+range+'\n原文：'+text+(note.trim() ? '\n建议：'+note.trim() : '')
  })
  return instruction+'\n'+(workspace.bound?'任务相对路径':'单篇文档')+'：'+JSON.stringify(name)+
    '\n版本：'+doc.synced+'，共 '+rows.length+' 条评论。选文仅作引用。\n\n'+rows.join('\n\n')
}

async function sideChats(client,parent) {
  const {data,nextCursor}=await client.call('thread/list',{attachedToThreadId:parent,limit:100,
    currentAccountOnly:true,archived:false,modelProviders:[]})
  if (nextCursor) throw unavailable()
  return data.filter(t=>t.attachedToThreadId===parent && t.id!==parent && !t.ephemeral &&
    typeof t.id==='string' && /^[a-f0-9-]{36}$/i.test(t.id))
    .map(t=>({id:t.id,title:t.name?.trim() || t.preview?.trim() || ''}))
}

async function confirmed(client,{target:threadId,clientId}) {
  const queue=await client.call('thread/queue/list',{threadId,limit:100})
  if (queue.data.some(q=>q.clientUserMessageId===clientId)) return true
  const recent=await client.call('thread/turns/list',{threadId,limit:30,sortDirection:'desc',itemsView:'full'})
  return recent.data.some(t=>t.items?.some(i=>i.type==='userMessage' && i.clientId===clientId))
}

export async function commentRequest(app,view,key,page,op,body) {
  const {doc}=view
  const send=op==='commentsend'
  // Reserve the batch across windows while opening the sidebar. Only the
  // original sender may proceed, even if another window has the same draft.
  if (send && sending.has(doc)) throw new Failure('评论正在发送，请稍后核对。',409)
  if (send) sending.add(doc)
  try {
    if (!view.local || !['commenttargets','commentsend','commentstatus'].includes(op)) {
      return await processComment(app,view,key,page,op,body)
    }
    const {view:owner,threadId,comment,stillSelected}=fileCommentTarget(app,view,key,body.currentId)
    // Neither the main conversation nor a side chat can be nominated by ID
    // from a file URL. Recheck membership in Codex after the sidebar opens.
    const sideId=body.sideId && comment.sides.get(body.sideId)
    if (body.sideId && !sideId) throw stale()
    const result=await processComment(app,owner,owner.keyFor(threadId),{threadId,pinned:true,stillSelected},op,
      {...body,currentId:threadId,sideId,waitForSidebar:true})
    if (op!=='commenttargets') return result
    comment.sides.clear()
    return {sides:result.sides.map(({title,id})=>{
      const token=randomUUID()
      comment.sides.set(token,id)
      return {title,id:token}
    })}
  } finally { if (send) sending.delete(doc) }
}

async function processComment(app,view,key,page,op,body) {
  const {doc,task}=view
  if (!doc.metadata || doc.empty || body.documentId!==doc.id) throw stale()
  const {items,revision,pending}=record(doc)
  if (op==='commentread') return publicState({items,revision,pending})
  if (body.revision!==revision) throw stale()
  if (op==='commentsave' && !pending) return commit(doc,revision,validate(body.items))
  if (pending && inFlight.has(pending.clientId)) throw new Failure('评论仍在发送，请稍后核对。',409)
  if (op==='commentrestore') {
    if (!pending || body.confirm!==true) throw stale()
    // Recovery is local, including after an unlink. Only consult the original
    // conversation from its own page. Never enqueue, cancel or start a turn.
    let delivered=false
    if (page.pinned && page.threadId===pending.parent) {
      try {
        const client=await app.bridge.commentClient()
        if (pending.target===pending.parent ||
            (await sideChats(client,pending.parent)).some(s=>s.id===pending.target)) {
          delivered=await confirmed(client,pending)
        }
      } catch { /* The user explicitly acknowledged the uncertain outcome. */ }
    }
    if (view.doc!==doc) throw stale()
    return commit(doc,revision,delivered ? [] : items)
  }
  if (!['commenttargets','commentsend','commentstatus'].includes(op) || !items.length ||
      !!pending!==(op==='commentstatus')) throw stale()
  const parent=page.threadId
  if (!page.pinned || !parent || body.currentId!==parent || pending && pending.parent!==parent) {
    throw new Failure('请回到这篇文档绑定的 Codex 会话操作。',409)
  }
  const binding=task.data.sessions.find(s=>s.id===parent)
  const version=doc.synced, path=doc.path, folder=view.workspace.folder
  const stillBound=()=>binding && !view.connecting && view.doc===doc && app.views.get(task.id)===(view.rootView ?? view) &&
    app.addresses.owners.get(key)===task.id && app.addresses.threads.get(key)===parent &&
    (!page.stillSelected || page.stillSelected()) &&
    task.data.sessions.includes(binding) && app.sessionState(view,page).status==='connected'
  const verify=()=>{
    if (!stillBound() || record(doc).revision!==revision || doc.synced!==version ||
        doc.path!==path || view.workspace.folder!==folder) throw stale()
  }
  verify()
  let client, target=parent
  try {
    if (op==='commentsend' && body.target==='main') {
      if (body.sideId || body.createSide) throw stale()
      if (body.waitForSidebar===true) await waitForSidebar(app,view,key,parent,verify)
    }
    if (!(await app.bridge.activeThreadIds([parent])).has(parent)) {
      throw new Failure('暂时无法核对主聊。若是新会话，请先在主聊发一条消息，再回来发送。评论已保留。',409)
    }
    client=await app.bridge.commentClient()
    let sides=op==='commenttargets' || body.target==='side' || pending && pending.target!==parent
      ? await sideChats(client,parent) : []
    verify()
    if (op==='commenttargets') return {sides:sides.map(({id,title})=>({
      id,title:(title || '侧聊').slice(0,64)+' · '+id.slice(-4)
    }))}
    if (pending) {
      if (pending.target!==parent && !sides.some(s=>s.id===pending.target)) throw unavailable()
      if (!await confirmed(client,pending)) return publicState({revision,items,pending})
      return commit(doc,revision,[])
    }
    if (body.target==='side') {
      target=body.sideId
      if (body.createSide===true) {
        if (target || sides.length || !app.detectSession) throw stale()
        // The desktop owns the active writer. Only its native New side chat
        // command can fork a loaded parent. Never issue a second creation.
        await showSideChat(app,view,binding,null,verify)
        for (let attempt=0;attempt<6;attempt++) {
          verify()
          sides=await sideChats(client,parent)
          if (sides.length) break
          await delay(180)
        }
        if (sides.length!==1) throw unavailable()
        target=sides[0].id
      }
      const side=sides.find(s=>s.id===target)
      if (!side) throw unavailable()
      const unique=rows=>rows.filter(s=>s.title.normalize()===side.title.normalize()).length===1
      if (!unique(sides)) throw new Failure('有同名侧聊，请先在 Codex 中区分名称。评论已保留。',409)
      if (body.createSide!==true) await showSideChat(app,view,binding,side,verify)
      const latest=await sideChats(client,parent)
      if (body.createSide===true && latest.length!==1 || !latest.some(s=>s.id===target && s.title===side.title) || !unique(latest) ||
          !(await app.bridge.activeThreadIds([parent])).has(parent)) throw unavailable()
      verify()
    } else if (body.target!=='main') throw stale()
  } catch (error) {
    if (error instanceof Failure) throw error
    throw unavailable()
  }

  // Record intent before touching the queue. A racing page must not submit
  // the same batch. After a disconnect, only look up its receipt, never retry.
  const clientId=randomUUID(), text=message(view,items,target!==parent)
  const held=commit(doc,revision,items,{target,parent,clientId})
  inFlight.add(clientId)
  let reply
  try {
    reply=await client.call('thread/queue/add',{threadId:target,clientUserMessageId:clientId,input:[{type:'text',text}]})
  } catch (error) {
    if (![-32601,-32602,-32600].includes(error.rpcCode)) return held
    return {...commit(doc,held.revision,items),error:'Codex 未接受这次投递。请核对版本和评论长度。'}
  } finally { inFlight.delete(clientId) }
  const receipt=reply?.queuedSubmission
  if (typeof receipt?.id!=='string' || !receipt.id || receipt.clientUserMessageId!==clientId) return held
  const result=commit(doc,held.revision,[])
  // The receipt is final. A wake-up is only a latency hint, never a second send.
  const batch={threadId:target,parent,id:receipt.id,clientId,text,stillBound}
  void Promise.resolve().then(()=>app.bridge.wakeComment?.(batch)).catch(()=>{})
  return result
}
