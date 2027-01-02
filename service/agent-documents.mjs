import fs from 'node:fs'
import path from 'node:path'
import {documentFolderName} from './task-directories.mjs'
import {createHash,randomUUID} from 'node:crypto'
import {Failure,MAX_BYTES,readFile} from './library.mjs'
import {attachSpec,checkSpecGroups,reviewSpec} from './spec.mjs'
import {planIndex} from './index-review.mjs'

// Pin a request to a conversation's actual folder, not to whichever document
// happens to be selected when the agent finishes writing.
export function agentScope(workspace) {
  const {bound,library,folder,owner}=workspace
  if (!bound || (library.isDraftRoot?.(folder) ?? folder===library.draftsPath)) return null
  const {dev,ino}=fs.statSync(workspace.checkedFolder(folder),{bigint:true})
  // Splitting a shared editor leaves the review batch in the same task.
  // The canonical path and directory identity still pin every operation.
  const taskId=owner.workspace?.scopeOwner ?? owner.id
  return createHash('sha256').update([taskId,folder,dev,ino].join('\0')).digest('base64url')
}

// Validate raw segments before any normalization. Never traverse a symlink,
// even if it points back into the task. Only batch creation may add parents.
function directory(workspace,parts,created) {
  let dir=workspace.checkedFolder(workspace.folder)
  for (const part of parts) {
    if (!documentFolderName(part) || Buffer.byteLength(part)>255) {
      throw new Failure('请使用任务内的相对目录，不能包含隐藏目录、依赖目录或素材目录。',403)
    }
    dir=path.join(dir,part)
    let stat=fs.lstatSync(dir,{throwIfNoEntry:false})
    if (!stat && created) {
      fs.mkdirSync(dir,{mode:0o700})
      stat=fs.lstatSync(dir)
      created.push({dir,stat})
    }
    if (!stat?.isDirectory()) throw new Failure('找不到普通文档目录，请核对路径。',409)
    workspace.checkedFolder(dir)
  }
  return dir
}

function partsOf(name) {
  if (typeof name!=='string' || !name || Buffer.byteLength(name)>4096) throw new Failure('请提供有效的相对路径。')
  return name.split('/')
}

function target(workspace,name,created) {
  const parts=partsOf(name)
  const base=parts.pop()
  return {folder:directory(workspace,parts,created),base}
}

export function listAgentDocuments(workspace,relative) {
  const folder=relative===undefined ? workspace.folder : directory(workspace,partsOf(relative))
  const {documents,directories}=workspace.documentEntries(folder)
  const prefix=relative===undefined ? '' : relative+'/'
  return {bound:true,listing:relative ?? '',directories:directories.map(name=>prefix+name),
    documents:documents.map(d=>({...d,name:prefix+d.name}))}
}

function readSet(workspace,names,load) {
  if (!Array.isArray(names) || !names.length || names.length>100) {
    throw new Failure('每次请指定 1 至 100 篇文档。')
  }
  const seen=new Set()
  let size=0
  return names.map(name=>{
    if (typeof name!=='string' || seen.has(name.normalize().toLowerCase())) {
      throw new Failure('请提供不重复的文档名。')
    }
    seen.add(name.normalize().toLowerCase())
    const {folder,base}=target(workspace,name)
    const source=load(folder,base)
    size+=Buffer.byteLength(source.text)
    if (size>MAX_BYTES) throw new Failure('文档总大小超过 8 MB，请分批读取。',413)
    return {document:name,...source}
  })
}

// Reference reads must not open a Document. Doing so would publish a copy,
// create a record and change the task's membership even for an untouched file.
export function readReferenceDocuments(workspace,names) {
  return readSet(workspace,names,(folder,base)=>{
    const file=workspace.documentPath(folder,base,false)
    return {text:readFile(file,{rejectLinks:true}).text}
  })
}

export function readNamedDocuments(workspace,names,author) {
  const staged=[],docs=[]
  const scope=agentScope(workspace)
  try {
    const result=readSet(workspace,names,(folder,base)=>{
      const doc=workspace.openDocument(folder,base,false,staged)
      docs.push(doc)
      const pendingEdits=doc.pendingEdits(author)
      const byId=new Map(doc.data.pending.map(item=>[item.id,item]))
      for (const edit of pendingEdits) {
        const spec=reviewSpec(byId.get(edit.id),scope,doc.synced)
        if (spec) edit.spec=spec
      }
      const origins=(doc.data.specOrigins??[]).filter(o=>o.scope===scope && o.author===author)
        .map(({scope,author,...record})=>record)
      return {version:doc.synced,text:doc.sources.get(doc.synced),pendingEdits,
        ...(origins.length ? {specOrigins:origins} : {})}
    })
    checkSpecGroups(result.flatMap(doc=>doc.pendingEdits),true)
    workspace.track(docs,staged)
    return result
  } catch(error) {
    workspace.library.discardStaged(staged)
    throw error
  }
}

function preflight(workspace,entries,staged,createdDirs,author,prepared) {
  if (!Array.isArray(entries) || entries.length>100) {
    throw new Failure('每次请提交 1 至 100 篇文档。')
  }
  const {library}=workspace
  const seen=new Set()
  return entries.map(entry=>{
    const {name,create,text,version,edits,legacyAfters,legacyVersion,legacyBefore}=entry ?? {}
    const {folder,base}=target(workspace,name,create===true ? createdDirs : undefined)
    const file=workspace.documentPath(folder,base,create===true)
    const key=name.normalize().toLowerCase()
    if (seen.has(key)) throw new Failure('同一批次不能重复指定文档：'+name)
    seen.add(key)
    if (create===true) {
      if (legacyAfters!==undefined || version!==undefined || edits!==undefined || typeof text!=='string' ||
          !text.isWellFormed() || /[\0\r]/.test(text) || Buffer.byteLength(text)>MAX_BYTES) {
        throw new Failure('新文档请提供不超过 8 MB 的正文，使用 LF 换行：'+name)
      }
      return {name,file,text,created:true}
    }
    // Only the local read-only collector can supply verified source texts.
    // An unopened file joins the task only after the entire batch validates.
    if (prepared) {
      const doc=workspace.openDocument(folder,base,false,staged)
      if (!prepared.has(name) || doc.sources.get(doc.synced)!==prepared.get(name)) {
        throw new Failure('文稿版本已变化，请重新读取：'+name,409)
      }
      return {name,file,doc,created:false,items:doc.prepareSuggestions(doc.synced,edits,author)}
    }
    const known=library.index.find(d=>d.path===file)
    if (create!==undefined || text!==undefined || typeof version!=='string' || !known ||
        (known.id!==workspace.doc.id && !workspace.owner.workspace?.members.includes(known.id))) {
      throw new Failure('请先按文件名读取要修改的文档：'+name)
    }
    const doc=workspace.openDocument(folder,base,false,staged)
    if (doc.id!==known.id || doc.synced!==version) throw new Failure('文稿版本已变化，请重新读取：'+name,409)
    return {name,file,doc,created:false,legacy:legacyAfters===undefined ? undefined : {legacyAfters,legacyVersion,legacyBefore},items:doc.prepareSuggestions(version,edits,author)}
  })
}

// Undo only our own, still-empty placeholders. Never unlink a replacement
// or an externally edited file, even if committing the index failed.
function release({file,stat}) {
  const now=fs.lstatSync(file,{throwIfNoEntry:false})
  if (now?.isFile() && !now.size && now.nlink===1 && now.dev===stat.dev && now.ino===stat.ino &&
      now.ctimeMs===stat.ctimeMs) fs.unlinkSync(file)
}

export function submitDocuments(workspace,entries=[],directories=[],author,spec,delivery) {
  if (!Array.isArray(directories) || directories.length>100 || (!directories.length && !entries?.length)) {
    throw new Failure('请指定文档或目录，每类最多 100 项。')
  }
  const createdDirs=[]
  const staged=[],reserved=[],submitted=[]
  try {
    for (const name of directories) directory(workspace,partsOf(name),createdDirs)
    const plan=preflight(workspace,entries,staged,createdDirs,author,delivery?.sources)
    const batch=randomUUID(),submittedAt=Date.now()
    attachSpec(spec,entries,plan,batch,agentScope(workspace))
    if (spec) planIndex(workspace,plan)
    // Reserve every new name before creating review records. No awaits
    // between preflight, recording suggestions and publishing membership.
    for (const item of plan) {
      if (!item.created) continue
      workspace.checkedFolder(path.dirname(item.file))
      const fd=fs.openSync(item.file,'wx',0o600)
      try { reserved.push({file:item.file,stat:fs.fstatSync(fd)}) }
      finally { fs.closeSync(fd) }
    }
    const documents=plan.map(item=>{
      const {name,created,text}=item
      const doc=item.doc ?? workspace.openDocument(path.dirname(item.file),path.basename(item.file),false,staged)
      if (created && doc.sources.get(doc.synced)!=='') throw new Failure('新文档已有内容，请重新读取：'+name,409)
      const before=doc.data.pending.slice(),notice=doc.notice
      const items=created ? (text ? doc.prepareSuggestions(doc.synced,[{before:'',after:text}]) : []) : item.items
      if (created && item.spec) Object.assign(items[0],{specScope:item.specScope,spec:item.spec,indexTarget:item.indexTarget})
      for (const edit of items) Object.assign(edit,{turnId:batch,submittedAt})
      if (delivery) for (const edit of items) edit.request=delivery.request.slice(0,4096)
      const added=items.length ? doc.submitSuggestions(items,author,item.legacy) : 0
      submitted.push({doc,before,notice})
      return {document:name,version:doc.synced,created,added,pending:doc.data.pending.length}
    })
    delivery?.commitMaterials()
    workspace.track(submitted.map(s=>s.doc),staged)
    return {documents,directories:createdDirs.map(({dir})=>path.relative(workspace.folder,dir))}
  } catch(error) {
    let incomplete=false
    for (const {doc,before,notice} of submitted.reverse()) {
      doc.data.pending=before
      doc.notice=notice
      try { doc.persist() } catch { incomplete=true }
    }
    try { workspace.library.discardStaged(staged) } catch { incomplete=true }
    for (const item of reserved) {
      try { workspace.checkedFolder(path.dirname(item.file)); release(item) } catch { incomplete=true }
    }
    // Remove only empty directories we created, deepest first.
    for (const {dir,stat} of createdDirs.reverse()) {
      try {
        workspace.checkedFolder(path.dirname(dir))
        const now=fs.lstatSync(dir,{throwIfNoEntry:false})
        if (now?.isDirectory() && now.dev===stat.dev && now.ino===stat.ino) fs.rmdirSync(dir)
      } catch { incomplete=true }
    }
    if (incomplete) throw new Failure('批量提交中断，请核对文档列表和待审建议后重试。',500)
    if (error.code==='EEXIST') throw new Failure('文档名称已被占用，请刷新列表。',409)
    throw error
  }
}
