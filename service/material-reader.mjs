import path from 'node:path'
import {Failure,Library} from './library.mjs'
import {FileArea} from './workspace.mjs'
import {agentScope,listAgentDocuments,readReferenceDocuments} from './agent-documents.mjs'
import {readTaskMaterial} from './materials.mjs'
import {prepareReview} from './readonly-delivery.mjs'

// The desktop read-only sandbox cannot use a Unix socket. Both the CLI and
// the service resolve the persisted binding without opening a live workspace.
function resolve(home,threadId) {
  const library=new Library(home,{initialize:false})
  const owner=library.managedTask(threadId)
  if (!owner) return
  const record=owner.workspace
  const folder=record?.folder ?? (owner.path && path.dirname(owner.path))
  if (!folder || record?.closed) throw new Failure('请先选择任务文件夹。',403)
  const bound=record ? !record.single : library.isDraftTask(folder)
  const workspace=new FileArea(library,folder,bound)
  workspace.owner=owner
  const active=record ? record.activeId : owner.id
  const doc=active && (!record || record.members.includes(active)) && library.index.find(d=>d.id===active)
  workspace.doc=doc || {empty:true}
  return {workspace,scope:agentScope(workspace)}
}

const fields=new Map([
  ['prepare',['scope','documents','directories','materials']],
  ['documents',['scope','directory']],
  ['read',['scope','name','names']],
  ['materials',[]],
  ['material',['scope','name']]
])

export function managedReferences(home,request) {
  const {threadId,action,directory,name,names}=request
  const allowed=fields.get(action)
  if (!allowed) return
  const bound=resolve(home,threadId)
  if (!bound) return // Ordinary chats continue via the authenticated service.
  if (Object.keys(request).some(key=>key!=='action' && key!=='threadId' && !allowed.includes(key))) {
    throw new Failure('只读会话只能读取任务文件，不能新建或修改文件。',403)
  }
  const {workspace,scope}=bound
  const {doc,folder,owner}=workspace
  const changed=new Failure('任务关联已变化，请重新获取文件列表。',409)
  const current=action==='read' && names===undefined && name===undefined && request.scope===undefined
  const scoped=action==='prepare' || action==='material' || (action==='read' && !current) || directory!==undefined
  if (!scope && (scoped || action==='materials')) throw new Failure('请先选择任务文件夹。',403)
  if (scoped && request.scope===undefined && action==='read') throw new Failure('请先获取当前任务的文件列表。',403)
  if ((scoped || request.scope!==undefined) && request.scope!==scope) throw changed

  let result
  if (action==='prepare') {
    result=prepareReview(workspace,threadId,request)
  } else if (action==='documents') {
    result=scope ? listAgentDocuments(workspace,directory) : {bound:false,documents:doc.empty ? [] : [
      {name:doc.name,current:true,pending:workspace.library.pendingCount(doc)}
    ]}
  } else if (action==='read') {
    if (name!==undefined && names!==undefined) throw new Failure('请只提供一组文档名。')
    if (current && !doc.path) throw new Failure('请先选择文档。',409)
    if (current && !scope && path.dirname(doc.path)!==folder) throw changed
    const paths=current ? [path.relative(folder,doc.path)] : names ?? [name]
    const documents=readReferenceDocuments(workspace,paths)
    result=documents.length===1 ? documents[0] : {documents}
  } else {
    result=readTaskMaterial(workspace,request)
  }
  // Do not release data after an unbind, move or task replacement. Named
  // references stay valid across an unrelated change of the selected document.
  const next=resolve(home,threadId)
  if (next?.scope!==scope || next.workspace.owner.id!==owner.id ||
      ((current || !scope) && next.workspace.doc.path!==doc.path)) throw changed
  return {scope,folder:scope ? path.basename(folder) : undefined,kind:'readonly',...result}
}
