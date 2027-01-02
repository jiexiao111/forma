import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {join,relative} from 'node:path'
import {agentScope} from '../../service/agent-documents.mjs'
import {documentBody,isOrdinary,Library,readFile} from '../../service/library.mjs'
import {locate,merge,revision} from '../../service/review.mjs'
import {documentFolderName} from '../../service/task-directories.mjs'
import {FileArea} from '../../service/workspace.mjs'

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
class ReceiptError extends Error {}
function requireThat(ok,message='无法核对本批 SPEC 的逐条接受记录。') {
  if (!ok) throw new ReceiptError(message)
}
function unique(items) {
  requireThat(items.length===1,'任务、会话或文档关联已变化。')
  return items[0]
}

// Read a consistent set of local records. Opening a Forma Document here would
// write a working copy and could change the user's workspace. Forma replaces
// records atomically, including the pending list and its acceptance receipts.
function snapshot(home) {
  const files=new Map()
  function signature(file) {
    const s=lstatSync(file,{bigint:true})
    requireThat(s.isFile() && s.nlink===1n && realpathSync.native(file)===file)
    return [s.dev,s.ino,s.ctimeNs].join('/')
  }
  function track(file) {
    files.set(file,signature(file))
    return file
  }
  track(join(home,'library.json'))
  const library=new Library(home,{initialize:false})
  const records=new Map()
  function record(id) {
    requireThat(uuid.test(id))
    if (!records.has(id)) {
      const file=track(join(home,'Records',id+'.json'))
      records.set(id,JSON.parse(readFileSync(file,'utf8')))
    }
    return records.get(id)
  }
  function check() {
    for (const [file,prior] of files) requireThat(signature(file)===prior,'核对期间记录有变化，请重试。')
  }
  return {library,track,record,check}
}

function verify(root,{scope,group,authorHash,documents},home) {
  requireThat(uuid.test(group) && scope && Array.isArray(documents) && documents.length>0 && documents.length<=100)
  const db=snapshot(home), {library}=db
  const board=unique([...library.boards.values()].filter(b=>b.kind==='ordinary' && uuid.test(b.threadId) &&
    createHash('sha256').update(b.threadId).digest('hex')===authorHash))
  const author=board.threadId, owner=library.ordinaryOwner(author)
  const grant=board.workspace
  requireThat(owner && grant.folder===root && !grant.single && !grant.closed && isOrdinary(owner,author))
  const workspace=Object.assign(new FileArea(library,root,true),{owner:{...owner,workspace:grant}})
  requireThat(agentScope(workspace)===scope)
  unique(db.record(owner.id).sessions.filter(s=>s.kind==='ordinary' && s.id===author))
  const members=new Set(grant.members),ids=new Set(),counts=new Map()
  for (const {edits,history} of documents) {
    requireThat(Array.isArray(edits) && (edits.length>0 || history?.length) && edits.length<=100)
    for (const {id,decision} of edits) {
      requireThat(uuid.test(id) && !ids.has(id) && typeof decision==='string' && decision)
      ids.add(id)
      counts.set(decision,(counts.get(decision) ?? 0)+1)
    }
  }
  requireThat(ids.size>0)
  function checkDecision(item) {
    requireThat(item?.group===group && !item.stale && !item.casesStale &&
      item.count===counts.get(item.decision) && (item.caseCount===undefined || item.caseCount===ids.size))
    requireThat(!item.adjustRequested && !item.feedback?.some(f=>f?.result==='adjust'),'体验反馈仍要求调整，请交给 AI 复核。')
  }
  const seen=new Set()
  let pending=false
  for (const {name,edits,hash,history=[]} of documents) {
    const parts=name.split('/'),base=parts.pop()
    requireThat(parts.every(documentFolderName))
    const file=workspace.documentPath(join(root,...parts),base,false)
    requireThat(relative(root,file)===name)
    const info=unique(library.index.filter(d=>d.path===file))
    requireThat(members.has(info.id) && !seen.has(info.id))
    seen.add(info.id)
    const doc=db.record(info.id)
    const source=readFile(db.track(file),{rejectLinks:true})
    const {text}=source
    const sources=new Map(doc.sources)
    requireThat(sources.get(revision(info.id,text))===text,'文档内容已变化，请重新核对。')
    for (const prior of history) {
      const missing=new Map(prior.edits.map(e=>[e.id,e.decision]))
      requireThat(missing.size>0 && missing.size===prior.edits.length && prior.group!==group)
      for (const origin of doc.specOrigins ?? []) {
        if (origin.group!==prior.group) continue
        requireThat(origin.scope===scope && origin.author===author && !origin.adjustRequested &&
          !origin.stale && !origin.casesStale && origin.acceptedIds?.length)
        for (const id of origin.acceptedIds)
          requireThat(missing.get(id)===origin.decision && missing.delete(id))
      }
      requireThat(!missing.size,'前轮接受回执缺失或不完整。')
    }
    const expected=new Map(edits.map(e=>[e.id,e.decision]))
    for (const origin of doc.specOrigins ?? []) {
      if (origin.group!==group) continue
      checkDecision(origin)
      requireThat(origin.scope===scope && origin.author===author && Array.isArray(origin.acceptedIds) &&
        origin.acceptedIds.length,'缺少本批逐条接受记录，请重新复核。')
      for (const id of origin.acceptedIds) {
        requireThat(expected.get(id)===origin.decision && expected.delete(id))
      }
    }
    const remaining=[]
    for (const item of doc.pending) {
      requireThat(item.specScope===scope && item.author===author && expected.has(item.id) &&
        expected.get(item.id)===item.spec?.decision,'同篇仍有其他建议或本批建议已变化。')
      checkDecision(item.spec)
      const change=locate(item,sources.get(item.key),text)
      requireThat(!change.conflict,'待审建议与正文冲突。')
      remaining.push(change)
      expected.delete(item.id)
      pending=true
    }
    requireThat(!expected.size,'有建议未找到接受记录，可能已拒绝或替换。')
    // A partial acceptance may legitimately move other ranges. Project the
    // remainder over the current text to catch edits outside those ranges.
    if (hash && remaining.length) {
      const draft=merge(text,remaining)
      const bytes=documentBody(draft,source)
      requireThat(createHash('sha256').update(bytes).digest('hex')===hash,'待审内容与登记稿不符。')
    }
  }
  db.check()
  requireThat(agentScope(workspace)===scope)
  return pending ? 'pending' : 'accepted'
}

// Trusted local delivery only. Do not expose this as a service/CLI operation.
// The caller separately checks sealed hashes for the final files and indexes.
export function verifyReceipts(root,plan,{home=join(homedir(),'Library/Application Support/Forma')}={}) {
  try { return verify(root,plan,home) }
  catch (error) {
    if (error instanceof ReceiptError) throw error
    throw Error('无法读取本地 SPEC 回执或核实文档路径。')
  }
}
