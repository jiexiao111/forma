import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {Failure,MAX_BYTES} from './library.mjs'
import {agentScope,readReferenceDocuments,submitDocuments} from './agent-documents.mjs'
import {agentMaterial,agentText,materialDirectory,textLimit} from './materials.mjs'
import {documentFolderName} from './task-directories.mjs'
import {validName} from './workspace.mjs'

function invalid() {
  throw new Failure('收稿格式不完整，请让 Codex 重新准备并发送。')
}

function shape(value,fields) {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).some(k=>!fields.includes(k))) invalid()
}

function validateNames(entries,kind,reply) {
  const seen=new Set()
  entries.forEach(item=>{
    if (kind!=='directory') {
      const edit=reply && kind==='document' && !item?.create
      shape(item,reply ? ['name','create',edit ? 'edits' : 'text'] : ['name','create'])
      if (item.create!==undefined && item.create!==true) invalid()
      if (edit) {
        if (!Array.isArray(item.edits) || !item.edits.length) invalid()
        for (const change of item.edits) shape(change,['before','after'])
      } else if (reply && (typeof item.text!=='string' || !item.text.isWellFormed() || item.text.includes('\0'))) invalid()
    }
    const name=kind==='directory' ? item : item.name
    if (typeof name!=='string' || !name || Buffer.byteLength(name)>4096) invalid()
    const key=name.normalize().toLowerCase()
    if (seen.has(key)) throw new Failure('请勿重复指定同名文件或目录。')
    seen.add(key)
  })
}

// Check only the requested paths. Missing parents are recorded, never created
// by the sandboxed CLI. The service rechecks them before publishing a batch.
function inspect(workspace,threadId,{documents=[],directories=[],materials=[]},reply=false) {
  const scope=agentScope(workspace)
  if (!scope || !threadId) throw new Failure('请先关联任务文件夹。',403)
  if (![documents,directories,materials].every(Array.isArray) ||
      !(documents.length+directories.length+materials.length) ||
      Math.max(documents.length,directories.length,materials.length)>100) {
    throw new Failure('请指定文档、目录或文本素材，每类最多 100 项。')
  }
  validateNames(directories,'directory',reply)
  validateNames(documents,'document',reply)
  validateNames(materials,'material',reply)
  const paths=new Map()
  function folder(parts) {
    let dir=workspace.folder
    for (const part of parts) {
      if (!documentFolderName(part) || Buffer.byteLength(part)>255) throw new Failure('请使用任务内的普通子目录。',403)
      dir=path.join(dir,part)
      if (paths.has(dir)) continue
      const stat=fs.lstatSync(dir,{throwIfNoEntry:false})
      if (stat) {
        if (!stat.isDirectory()) throw new Failure('请核对目录，不能使用链接或同名文件。',409)
        workspace.checkedFolder(dir)
      }
      paths.set(dir,stat ? [stat.dev,stat.ino] : null)
    }
    return dir
  }
  for (const name of directories) folder(name.split('/'))
  const existing=[]
  for (const {name,create} of documents) {
    const parts=name.split('/'), base=parts.pop()
    if (!validName(base) || Buffer.byteLength(base)>255) throw new Failure('请使用有效的 Markdown 文件名。')
    const parent=folder(parts)
    if (!create) existing.push(name)
    else if (paths.get(parent)!==null) workspace.documentPath(parent,base,true)
  }
  const originals=existing.length ? readReferenceDocuments(workspace,existing) : []
  const sources=new Map(originals.map(d=>[d.document,d.text]))
  const docs=documents.map(({name,create})=>({name,create,text:sources.get(name) ?? ''}))
  const view={workspace,doc:{empty:true}}
  let bytes=0
  const assets=materials.map(({name,create,text})=>{
    if (!agentText(name)) throw new Failure('请使用不含路径的 Markdown 或 TXT 素材名称。')
    if (reply && Buffer.byteLength(text)>textLimit) throw new Failure('文本素材不能超过 512 KB。',413)
    const file=path.join(materialDirectory(view.doc,false,workspace),name)
    if (workspace.library.index.some(d=>d.path===file)) throw new Failure('该素材作为文档打开过，请在原文档送审。',409)
    if (create) {
      if (fs.lstatSync(file,{throwIfNoEntry:false})) throw new Failure('已存在同名素材，请重新读取。',409)
      return {name,create,text:''}
    }
    const asset=agentMaterial(view,{name})
    bytes+=Buffer.byteLength(asset.text)
    if (bytes>MAX_BYTES) throw new Failure('素材总大小超过 8 MB，请分批读取。',413)
    return asset
  })
  // A receipt pins names, create/update intent, task, chat and source versions.
  // It is a freshness check, never a substitute for the verified watch.
  const receipt=createHash('sha256').update(JSON.stringify([threadId,scope,docs,directories,[...paths],
    assets.map(({name,create,version})=>[name,create,version])])).digest('hex').slice(0,32)
  return {receipt,documents:docs,directories,materials:assets}
}

export function prepareReview(workspace,threadId,request) {
  return inspect(workspace,threadId,request)
}

function publish(view,author,batch,base,request) {
  const {workspace}=view
  const {documents=[],directories=[],materials=[]}=batch
  const sources=new Map(base.documents.filter(d=>!d.create).map(d=>[d.name,d.text]))
  const written=[]
  const commitMaterials=()=>{
    for (const [i,item] of materials.entries()) {
      const before=base.materials[i]
      const result=agentMaterial(view,{...item,version:before.version})
      written.push({before,result})
    }
  }
  try {
    if (documents.length || directories.length) {
      return submitDocuments(workspace,documents,directories,author,undefined,{sources,commitMaterials,request})
    }
    commitMaterials()
    return {documents:[],directories:[]}
  } catch (error) {
    // Roll back only our own versions. An external edit always wins.
    let incomplete=false
    for (const {before,result} of written.reverse()) {
      const {name,created,version}=result
      try {
        if (created) {
          if (agentMaterial(view,{name}).version!==version) { incomplete=true; continue }
          fs.unlinkSync(path.join(materialDirectory(view.doc,false,workspace),name))
        } else agentMaterial(view,{name,version,text:before.text})
      } catch { incomplete=true }
    }
    if (incomplete) throw new Failure('收稿中断，部分素材已发生变化，请核对素材列表。',409)
    throw error
  }
}

// A background reply can arrive while another editor on the same record is
// active. Verify the watched thread's editor and live directory grant together.
export function readonlyBinding({task,workspace},threadId) {
  const {owner,library}=workspace
  if (!threadId || owner.original!==task || owner.boardThread!==threadId ||
      library.managedBinding(threadId)!==task.id) return
  const grant=owner.workspace
  if (grant.closed || grant.single || !workspace.bound || grant.folder!==workspace.folder) return
  return task.data.sessions.find(s=>s.id===threadId && !s.archived &&
    (s.kind===undefined || s.kind==='readonly'))
}

export function collectReadonly(view,threadId,turn,observing) {
  const text=turn.text?.trim()
  if (!text || !/^```forma\b/m.test(text)) return false
  // A quoted example, even alongside a diff, is not a delivery.
  if (!text.startsWith('```forma')) return true
  const {task,workspace}=view
  if (observing || !turn.request?.trim() || !readonlyBinding(view,threadId)) {
    throw new Failure('无法核对只读会话和任务的关联，已暂停收稿。',403)
  }
  if (text.length>2_000_000) throw new Failure('本次回复过长，请分批送审。',413)
  const block=/^```forma[ \t]*\r?\n([\s\S]+)\r?\n```$/.exec(text)
  if (!block) invalid()
  let batch
  try { batch=JSON.parse(block[1]) } catch { invalid() }
  shape(batch,['receipt','documents','directories','materials'])
  if (!/^[0-9a-f]{32}$/.test(batch.receipt)) invalid()
  const base=inspect(workspace,threadId,batch,true)
  if (base.receipt!==batch.receipt) throw new Failure('任务或来源版本已变化，请让 Codex 重新读取后送审。',409)
  const {documents,directories}=publish(view,threadId,batch,base,turn.request)
  const messages=[]
  if (directories.length) messages.push('已创建 '+directories.length+' 个目录')
  if (base.materials.length) {
    messages.push('已保存 '+base.materials.length+' 份素材')
  }
  const count=documents.filter(d=>d.added).length
  if (count && messages.length) messages.push(count+' 篇文档已送审')
  task.notice=messages.join('，')
  return true
}
