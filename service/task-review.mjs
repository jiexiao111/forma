import path from 'node:path'
import {AcceptanceInterrupted,Failure} from './failure.mjs'
import {readFile} from './library.mjs'
import {agentScope} from './agent-documents.mjs'
import {containsDirectory} from './task-directories.mjs'
import {FileArea} from './workspace.mjs'
import {reviewSelection} from './review.mjs'
import {checkSpecGroups,reviewSpec} from './spec.mjs'
import {publishIndex} from './index-review.mjs'

// The catalog URL stays pinned to one file. Only an explicit selection of
// a registered task member can also review that task, never the whole tree.
export function reviewContext(app,view) {
  if (!view.local) return view
  const {doc}=view,selection=app.fileSelection
  if (selection?.doc!==doc || !doc.path) return
  const board=selection.threadId && app.library.workbench(selection.threadId)
  if (selection.threadId && board?.recordId!==selection.owner) return
  const record=app.library.index.find(item=>item.id===selection.owner)
  const owner=board ? {...record,workspace:board.workspace} : record
  const task=owner?.workspace
  if (!task || task.closed || task.single || !task.members.includes(doc.id) ||
      app.library.isDraftRoot(task.folder) || !containsDirectory(task.folder,path.dirname(doc.path))) return
  const live=app.views.get(owner.id)?.forThread(selection.threadId).workspace
  if (live) {
    if (live.bound && live.folder===task.folder) return {doc,workspace:live}
    return
  }
  // An offline task may have no live editor. Constructing a Workspace would
  // activate a document and publish a working copy just to count suggestions.
  const workspace=new FileArea(app.library,task.folder,true)
  workspace.owner=owner
  return {doc,workspace}
}

function* taskDocuments(view) {
  const w=view.workspace
  const members=new Set(w.owner.workspace?.members ?? [view.doc.id])
  for (const info of w.library.index) {
    if (members.has(info.id) && info.path && containsDirectory(w.folder,path.dirname(info.path))) yield info
  }
}

export function taskPendingCount(view) {
  let total=0
  for (const info of taskDocuments(view)) {
    // A damaged sibling record must not block writing the current document.
    try { total+=view.workspace.library.pendingCount(info) }
    catch { return null }
  }
  return total
}

// Reviewing a registered member must not open it as a new selection, reorder
// Recents or re-register a file that has since been replaced with a link.
function readMember(w,info) {
  w.library.requireCurrentIndex()
  const file=w.documentPath(path.dirname(info.path),path.basename(info.path),false)
  const source=readFile(file,{rejectLinks:true})
  const doc=w.library.record(info)
  if (doc.path!==file) throw new Failure('文档已变化。',409)
  return {doc,state:doc.state(source)}
}

// Both navigation and regeneration resolve a current member by ID. A path
// supplied by the page is only ever compared with the catalog entry.
export function reviewTarget(view,body) {
  const w=view.workspace
  const stale=()=>new Failure('文档或建议已变化，请刷新后重新选择。',409)
  if (!body.scope || body.scope!==agentScope(w) || body.documentId!==view.doc.id) throw stale()
  for (const info of taskDocuments(view)) {
    if (info.id!==body.id) continue
    if (path.relative(w.folder,info.path)!==body.name) throw stale()
    const target=readMember(w,info)
    if (target.state.version!==body.version) throw stale()
    return target
  }
  throw stale()
}

export function openReviewDocument(view,body) {
  const {doc,state}=reviewTarget(view,body)
  if (!state.suggestions.some(item=>item.id===body.suggestionId)) {
    throw new Failure('建议已处理，请刷新后重新选择。',409)
  }
  return doc
}

// A case belongs to the whole submission. Recheck all members before
// changing only its pending metadata, never the decisions or Markdown.
function saveFeedback(plan,{group,index,result,note}) {
  if (typeof group!=='string' || !group || !Number.isInteger(index) || index<0 ||
      !['ok','adjust','skip'].includes(result) || (note!==undefined &&
      (result!=='adjust' || typeof note!=='string' || !note.isWellFormed() || note.includes('\0') || note.length>500))) {
    throw new Failure('请核对体验反馈，调整说明最多 500 字。')
  }
  const items=plan.flatMap(p=>p.items)
  const spec=items[0]?.spec
  if (!spec?.cases?.[index] || items.some(s=>s.spec.casesStale || s.spec.stale)) {
    throw new Failure('体验用例已变化，请刷新后重新核对。',409)
  }
  const feedback=spec.feedback.slice()
  feedback[index]={result,...(note?.trim() ? {note} : {})}
  const saved=[]
  try {
    for (const {doc,items} of plan) {
      const ids=new Set(items.map(s=>s.id))
      const before=doc.data.pending
      const updates=new Map()
      for (const s of before) {
        if (ids.has(s.id)) updates.set(s.id,{...s,spec:{...s.spec,feedback}})
      }
      doc.replacePending(updates)
      saved.push({doc,before})
    }
  } catch {
    let incomplete=false
    for (const {doc,before} of saved.reverse()) {
      doc.data.pending=before
      try { doc.persist() } catch { incomplete=true }
    }
    throw new Failure(incomplete ? '部分体验反馈无法恢复，请刷新后核对。' : '体验反馈未保存，请重试。',500)
  }
  return {feedback}
}

export function taskReview(view,body,op) {
  const w=view.workspace,scope=agentScope(w)
  const apply=op==='taskdecide'
  if (!scope || body.documentId!==view.doc.id || (op!=='taskreview' && body.scope!==scope)) {
    throw new Failure('任务已变化，请重新打开批量审阅。',409)
  }
  const {decision,selection}=body
  const wanted=new Map()
  if (apply) {
    if (!Array.isArray(selection) || !selection.length)
      throw new Failure('请选择要处理的建议。')
    if (body.individual && (selection.length!==1 || selection[0]?.ids?.length!==1))
      throw new Failure('请单独确认一条建议。')
    for (const item of selection) {
      if (!item?.id || wanted.has(item.id))
        throw new Failure('请重新选择文档。')
      wanted.set(item.id,item)
    }
  }
  const documents=[],unavailable=[],plan=[]
  for (const info of taskDocuments(view)) {
    const name=path.relative(w.folder,info.path)
    let target
    try {
      if (apply ? !wanted.has(info.id) : !w.library.pendingCount(info)) continue
      target=readMember(w,info)
    } catch {
      unavailable.push(name)
      continue
    }
    const {doc,state}=target
    const {id,version,suggestions}=state
    if (apply) {
      const item=wanted.get(id)
      if (name!==item.name) throw new Failure('文档位置已改变，请刷新后重新选择。',409)
      const {chosen,latest}=reviewSelection(state,{ids:item.ids,version:item.version,decision})
      const safe=chosen.filter(s=>decision!=='accept' || body.individual===true || !s.conflict)
      plan.push({doc,version,name,ids:safe.map(s=>s.id),kept:latest.length})
      continue
    }
    const items=suggestions.map((s,i)=>{
      const item=doc.data.pending[i]
      const spec=reviewSpec(item,scope,doc.synced)
      return {...s,batch:item.turnId||s.id,submittedAt:item.submittedAt,...(spec ? {spec} : {})}
    })
    if (op==='taskfeedback') {
      const targets=items.filter(s=>s.spec && s.spec.group===body.group)
      if (targets.length) plan.push({doc,items:targets})
    }
    documents.push({id,name,version,items})
  }
  if (!apply) {
    // Partial decisions, re-generated suggestions or changed base versions
    // cannot reuse the old review as evidence for the remaining selection.
    checkSpecGroups(documents.flatMap(doc=>doc.items))
    if (op==='taskfeedback') return saveFeedback(plan,body)
    return {scope,documents,unavailable}
  }
  if (plan.length!==wanted.size) throw new Failure('部分文档已不可用，请刷新后重试。',409)
  let processed=0,skipped=0
  const failed=[],interrupted=[]
  for (const {doc,name,ids,version,kept} of plan) {
    skipped+=wanted.get(doc.id).ids.length-ids.length
    if (!ids.length) continue
    try {
      doc.decide({version,decision,ids,confirmConflict:body.individual===true})
      processed+=ids.length-kept
    } catch (error) {
      failed.push(name)
      if (error instanceof AcceptanceInterrupted) interrupted.push(name)
    }
  }
  const indexWarning=processed && decision==='accept' && publishIndex(w,scope)
  const warning=[interrupted.length && interrupted.join('、')+' 的'+AcceptanceInterrupted.hint,
    indexWarning].filter(Boolean).join(' ')
  w.mirror?.()
  return {processed,skipped,failed,...(warning ? {warning} : {})}
}
