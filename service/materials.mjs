import * as fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { markdownLanguage } from '../web/vendor.js'
import { inlineTarget } from '../web/images.js'
import { atomicWrite, Failure, MAX_BYTES, readFile } from './library.mjs'

const uploadLimit=32*1024*1024
export const textLimit=512*1024
const imageLimit=12*1024*1024
// macOS sys/fcntl.h O_NOFOLLOW_ANY covers intermediate components too.
const noLinks=process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW
const previews=new WeakMap()
const documentImages=new WeakMap()
const indexes=new WeakMap()
const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'}
const validName=name=>typeof name==='string' && name && name===name.trim() && !name.startsWith('.') &&
  !/[\/\\:\x00-\x1f\x7f\uFFFD]/u.test(name) && Buffer.byteLength(name)<=255

// Only an explicit folder binding (or the built-in Drafts folder) grants
// access beyond a standalone Markdown file and its own attachments.
export function materialScope({workspace,doc}) {
  const shared=workspace?.bound
  const folder=shared ? workspace.folder : doc.path && path.dirname(doc.path)
  if (!folder) return doc.id
  // Keep the same scope when adding files or switching documents, but never
  // carry an outstanding request across a replacement at the same path.
  const entry=fs.lstatSync(folder,{bigint:true,throwIfNoEntry:false})
  const parts=[shared ? '' : doc.id,folder,entry?.dev,entry?.ino,entry?.birthtimeNs]
  return createHash('sha256').update(parts.join('\0')).digest('base64url')
}

// Edits affect every enclosing library. A membership change only affects
// views sharing that exact root, even if another task encloses it.
export function invalidateMaterials(app,{paths=[],roots=[]}) {
  const revision=randomUUID()
  const pages=[...app.views.values()].flatMap(v=>[v,...(v.browsers?.values() ?? [])])
  for (const view of [...pages,...app.access.values()]) {
    const {workspace,doc}=view
    if (workspace.bound ? roots.includes(workspace.folder) || paths.some(file=>file?.startsWith(workspace.folder+path.sep)) :
        doc.path && paths.includes(doc.path)) view.materialRevision=revision
  }
}
function baseDirectory(doc,workspace) {
  if (doc.empty && !workspace?.bound) throw new Failure('请先选择任务文件夹。',409)
  const dir=doc.empty ? workspace.folder : path.dirname(doc.path)
  if (workspace?.bound) {
    if (workspace.folder!==dir && workspace.documentDirectory?.(doc)!==dir) {
      throw new Failure('任务已切换，请刷新素材列表。',409)
    }
    return workspace.checkedFolder(workspace.folder)
  }
  if (fs.realpathSync.native(dir)!==dir || !fs.lstatSync(doc.path,{throwIfNoEntry:false})?.isFile()) {
    throw new Failure('文档位置已变更或不可用，请重新打开文档。',403)
  }
  return dir
}
// Directory names originate in the service. Browser requests only carry
// opaque IDs and an upload basename, never a directory or relative path.
export function materialDirectory(doc,create=false,workspace) {
  const name=workspace?.bound ? 'assets' : doc.attachmentFolder ?? path.parse(doc.path).name+'.assets'
  if (!validName(name)) throw new Failure('素材文件夹名无效。',403)
  const folder=path.join(baseDirectory(doc,workspace),name)
  if (create) {
    try { fs.mkdirSync(folder,{mode:0o700}) }
    catch(e) { if (e.code!=='EEXIST') throw e }
  }
  const entry=fs.lstatSync(folder,{throwIfNoEntry:false})
  if (entry && !entry.isDirectory()) throw new Failure('素材文件夹不可用，请检查是否为链接或同名文件。',403)
  return folder
}

// Use the editor's Markdown parser so examples in code and plain filenames
// don't count. Only links in the saved document are considered.
function referencedNames(text,directory) {
  const names=new Set()
  // All supported local links, images and reference labels start with '['.
  if (!text.includes('[')) return names
  const references=new Map(), labels=new Set()
  const label=s=>s.trim().replace(/\s+/g,' ').toLowerCase()
  const content=n=>text.slice(n.from,n.to)
  function include(raw) {
    const parts=relativeParts(raw.replace(/^<|>$/g,'').split(/[?#]/,1)[0],directory)
    if (parts?.length===2 && (parts[0]==='assets' || parts[0].endsWith('.assets'))) {
      names.add(parts.join('/').normalize())
    }
  }
  markdownLanguage.parser.parse(text).iterate({enter(n) {
    if (!['Image','Link','LinkReference'].includes(n.name)) return
    const url=n.node.getChild('URL'), key=n.node.getChild('LinkLabel')
    if (n.name==='LinkReference') {
      if (url && key) references.set(label(content(key).slice(1,-1)),content(url))
    } else if (url) include(content(url))
    else {
      const inline=inlineTarget(n.node,(a,b)=>text.slice(a,b))
      if (inline?.target) return include(inline.target)
      const [start,end]=n.node.getChildren('LinkMark')
      if (start && end) labels.add(label((key && content(key).slice(1,-1)) || text.slice(start.to,end.from)))
    }
  }})
  for (const key of labels) if (references.has(key)) include(references.get(key))
  return names
}

const textTypes=new Set(['.txt','.md','.markdown','.csv','.json','.log'])
function previewType(name,size) {
  const ext=path.extname(name).toLowerCase()
  if (size<=imageLimit && imageTypes[ext]) return imageTypes[ext]
  if (size<=textLimit && textTypes.has(ext)) return 'text/plain'
}

function identifier(scope,relativePath,stat) {
  return createHash('sha256').update(JSON.stringify([scope,relativePath,stat.ino,stat.size,stat.ctimeMs])).digest('base64url')
}

// Index each saved file once per change. Never open sibling documents as
// workbench documents or publish their contents to the conversation.
async function referencesFor(file,cache,base) {
  const stat=await fs.promises.lstat(file)
  if (!stat.isFile() || stat.nlink!==1 || stat.size>MAX_BYTES) return
  const stamp=[base,stat.dev,stat.ino,stat.size,stat.ctimeMs,stat.mtimeMs].join(':')
  const old=cache.get(file)
  if (old?.stamp===stamp) return old.paths
  const handle=await fs.promises.open(file,fs.constants.O_RDONLY|noLinks|fs.constants.O_NONBLOCK)
  try {
    const opened=await handle.stat()
    if (!opened.isFile() || opened.nlink!==1 || opened.size>MAX_BYTES ||
        opened.dev!==stat.dev || opened.ino!==stat.ino) return
    const bytes=await handle.readFile()
    if (bytes.includes(0) || !isUtf8(bytes)) return
    const paths=referencedNames(bytes.toString('utf8').replace(/^\uFEFF/,''),directoryParts(base,file))
    cache.set(file,{stamp,paths})
    return paths
  } finally { await handle.close() }
}

// The agent needs the same inventory as the workbench, without scanning the
// text of other documents for reference counts or populating browser caches.
function materialFiles(doc,workspace) {
  const primary=materialDirectory(doc,false,workspace)
  const base=path.dirname(primary)
  const scope=materialScope({workspace,doc})
  const shared=!!workspace?.bound
  const folders=new Set([path.basename(primary)])
  if (shared) {
    // Shared links into an old attachment directory can outlive the file
    // it was originally named after. Keep those directories in place.
    for (const entry of fs.readdirSync(base,{withFileTypes:true})) {
      if (entry.isDirectory() && entry.name.endsWith('.assets') && validName(entry.name)) folders.add(entry.name)
    }
  }
  const items=[], files=new Map()
  for (const dir of folders) {
    const folder=path.join(base,dir)
    if (!fs.lstatSync(folder,{throwIfNoEntry:false})?.isDirectory()) continue
    for (const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name=entry.name
      if (!entry.isFile() || !validName(name)) continue
      const stat=fs.lstatSync(path.join(folder,name),{throwIfNoEntry:false})
      if (!stat?.isFile() || stat.nlink!==1) continue
      const relativePath=path.join(dir,name)
      const id=identifier(scope,relativePath,stat)
      const type=previewType(name,stat.size)
      if (type) files.set(id,{relativePath,type})
      items.push({id,name,relativePath,size:stat.size,kind:type?type.split('/')[0]:'file'})
    }
  }
  return {base,items,files}
}

export async function listMaterials(doc,workspace,checkScope=()=>{}) {
  const {base,items,files}=materialFiles(doc,workspace)
  const key=workspace ?? doc
  const counts=new Map(), cache=indexes.get(key) ?? new Map()
  const current=new Set()
  let incomplete=false
  if (items.length && workspace?.bound) {
    for (const name of workspace.names(base)) current.add(path.join(base,name))
    // Count only known documents below the root, without crawling the task.
    const members=new Set()
    for (const {workspace:w} of workspace.library.index) {
      if (w?.folder!==base || w.single || w.closed) continue
      for (const id of w.members) members.add(id)
    }
    if (members.size) for (const record of workspace.library.index) {
      if (!members.has(record.id) || !record.path || path.dirname(record.path)===base) continue
      try {
        if (workspace.documentDirectory(record)===path.dirname(record.path)) current.add(record.path)
      } catch { incomplete=true }
    }
  } else if (items.length) current.add(doc.path)
  for (const file of current) {
    checkScope()
    let paths
    try { paths=await referencesFor(file,cache,base) } catch { /* An unreadable file need not hide the library. */ }
    if (!paths) { incomplete=true; continue }
    for (const link of paths) counts.set(link,(counts.get(link) || 0)+1)
  }
  checkScope(true)
  for (const file of cache.keys()) if (!current.has(file)) cache.delete(file)
  indexes.set(key,cache)
  previews.set(key,files)
  for (const item of items) {
    item.referenceCount=counts.get(item.relativePath.normalize()) || 0
    item.used=item.referenceCount>0
  }
  items.sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}) || a.relativePath.localeCompare(b.relativePath))
  return {items,incomplete}
}

function safeContent(type,data) {
  switch(type) {
    case 'text/plain': return isUtf8(data) && !data.includes(0)
    case 'image/svg+xml': return isUtf8(data) && !data.includes(0) &&
      /^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--(?:[^-]|-(?!-))*-->\s*)*<svg(?:\s|\/?>)/.test(data.toString('utf8'))
    case 'image/png': return data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
    case 'image/jpeg': return data[0]===255 && data[1]===216 && data[2]===255
    case 'image/gif': return /^GIF8[79]a$/.test(data.toString('latin1',0,6))
    case 'image/webp': return data.toString('latin1',0,4)==='RIFF' && data.toString('latin1',8,12)==='WEBP'
    default: return false
  }
}

function directoryParts(base,file) {
  return path.relative(base,path.dirname(file)).split(path.sep).filter(Boolean)
}

function sourceDirectory({doc,workspace}) {
  return workspace.bound && !doc.empty ? directoryParts(workspace.folder,doc.path) : []
}

function relativeParts(raw,directory) {
  if (!raw || raw.length>4096) return
  // Strip a URL suffix before decoding so %23 and %3F stay in the filename.
  const target=raw.replace(/(\.[a-z0-9]{1,12})[?#].*$/i,'$1')
    .replace(/\\([ ()[\]#?%])/g,'$1').replace(/%(?![\da-f]{2})/gi,'%25')
  // Resolve literal parent prefixes against the source, never beyond the
  // authorized root. Encoded traversal and embedded separators stay invalid.
  const segments=target.split('/').filter(part=>part!=='.')
  let up=0
  while (segments[up]==='..') up++
  if (up>directory.length) return
  let parts
  try { parts=segments.slice(up).map(decodeURIComponent) }
  catch { return }
  if (!parts.length || !parts.every(validName)) return
  return directory.slice(0,directory.length-up).concat(parts)
}

function relativeFile(view,raw,directory) {
  const parts=relativeParts(raw,directory)
  if (!parts) return
  const {doc,workspace}=view
  if (!workspace.bound) {
    const own=doc.attachmentFolder ?? path.parse(doc.path).name+'.assets'
    if (parts.length<2 || parts[0]!==own) return
  }
  const ext=path.extname(parts.at(-1)).toLowerCase()
  const type=ext==='.svg' ? 'image/svg+xml' : imageTypes[ext]
  return {parts,type,ext}
}

function indexImages(view,text,directory=sourceDirectory(view)) {
  const scope=materialScope(view)
  const targets=new Map(), files=new Map()
  let covered=-1
  if (text?.includes('![')) markdownLanguage.parser.parse(text).iterate({enter(n) {
    if (n.name!=='Image' || n.from<covered) return
    const image=inlineTarget(n.node,(a,b)=>text.slice(a,b))
    if (!image) return false
    covered=image.to
    if (targets.has(image.target)) return false
    const file=relativeFile(view,image.target,directory)
    if (!file?.type) {
      targets.set(image.target,null)
    } else {
      const id=createHash('sha256').update(JSON.stringify([view.doc.id,scope,...directory,image.target])).digest('base64url')
      targets.set(image.target,id)
      files.set(id,file)
    }
    return false
  }})
  return {entries:targets.size ? [...targets] : undefined,files,scope}
}

// A preview never replaces the active Markdown buffer or its image IDs.
export function imageReferences(view,version) {
  const {doc}=view
  const cached=documentImages.get(view)
  if (cached?.doc===doc && cached.version===version && cached.scope===materialScope(view) && cached.path===doc.path) {
    return cached.entries
  }
  const index=indexImages(view,doc.sources.get(doc.synced))
  documentImages.set(view,{doc,path:doc.path,version,sources:new Map(),...index})
  return index.entries
}

// A preview can be redeemed between polls. Check the saved bytes directly
// without publishing a working copy or accepting a changed document.
export function currentPreview(view,source) {
  const {doc,workspace}=view
  try {
    if (doc!==source.doc || !doc.path || doc.path!==source.path || materialScope(view)!==source.scope) return false
    workspace.library.requireCurrentIndex(doc.path)
    return readFile(doc.path).version===source.version
  } catch { return false }
}

const missingImage=()=>new Failure('图片不可用，请检查文档中的相对路径。',404)

function imageReference(view,id) {
  const index=documentImages.get(view)
  const file=index?.files.get(id)
  if (!file || !currentPreview(view,index)) throw missingImage()
  return file
}

export function imageName(view,id) {
  return imageReference(view,id).parts.at(-1)
}

export function previewImage(view,id) {
  const file=imageReference(view,id)
  return {type:file.type,data:readReference(view,file,missingImage())}
}

function readReference(view,{parts,type},missing) {
  const {doc,workspace}=view
  const limit=type ? imageLimit : MAX_BYTES
  let dir=baseDirectory(doc,workspace)
  let fd
  try {
    for (const part of parts.slice(0,-1)) {
      dir=path.join(dir,part)
      if (!fs.lstatSync(dir).isDirectory()) throw missing
    }
    if (workspace.bound) workspace.checkedFolder(dir)
    const filename=path.join(dir,parts.at(-1))
    const entry=fs.lstatSync(filename)
    if (!entry.isFile() || entry.nlink!==1 || entry.size>limit) throw missing
    fd=fs.openSync(filename,fs.constants.O_RDONLY|noLinks|fs.constants.O_NONBLOCK)
    const stat=fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.size>limit ||
        stat.dev!==entry.dev || stat.ino!==entry.ino) throw missing
    const data=Buffer.alloc(stat.size)
    if (fs.readSync(fd,data)!==data.length || !safeContent(type ?? 'text/plain',data)) throw missing
    return data
  } catch { throw missing }
  finally { if (fd!==undefined) fs.closeSync(fd) }
}

// A click identifies a Link node in the saved revision, never a client path.
function linkAt(text,at) {
  if (!Number.isSafeInteger(at) || at<0 || at>=text.length) return
  const tree=markdownLanguage.parser.parse(text)
  const slice=(a,b)=>text.slice(a,b)
  let target,reference
  const label=value=>value.trim().replace(/\s+/g,' ').toLowerCase()
  tree.iterate({from:at,to:at+1,enter(n) {
    if (n.name==='Image') return false
    if (n.name!=='Link' || n.from!==at) return
    target=inlineTarget(n.node,slice)?.target
    const ref=n.node.getChild('LinkLabel')
    if (ref) reference=label(slice(ref.from+1,ref.to-1) || slice(at+1,ref.from-1))
    return false
  }})
  if (reference) tree.iterate({enter(n) {
    if (target || n.name!=='LinkReference') return
    const key=n.node.getChild('LinkLabel'), url=n.node.getChild('URL')
    if (key && url && label(slice(key.from+1,key.to-1))===reference) {
      target=slice(url.from,url.to).replace(/^<|>$/g,'')
    }
  }})
  return target
}

function previewId(index,file,data) {
  return createHash('sha256').update(JSON.stringify([index.doc.id,index.scope,file.parts])).update(data).digest('base64url')
}

const previewText=data=>data.toString('utf8').replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')

export function previewLink(view,{documentId,version,at,source}) {
  const {doc}=view
  const changed=new Failure('文档已变化，请返回正文重新打开链接。',409)
  if (doc.empty || doc.id!==documentId || doc.sync().version!==version) throw changed
  imageReferences(view,version)
  const index=documentImages.get(view)
  // Keep only server-resolved references for this revision. After Back, verify
  // the original file still matches before interpreting a saved link offset.
  let text=doc.sources.get(doc.synced),directory=sourceDirectory(view)
  if (source) {
    const parent=index.sources.get(source)
    if (!parent) throw changed
    const data=readReference(view,parent,changed)
    if (previewId(index,parent,data)!==source) throw changed
    text=previewText(data)
    directory=parent.parts.slice(0,-1)
  }
  const target=linkAt(text,at)
  if (!target) throw new Failure('找不到文件链接，请检查 Markdown 源码。',404)
  const file=relativeFile(view,target,directory)
  if (!file) throw new Failure('只能预览当前任务内可访问的本地文件。',403)
  const name=file.parts.at(-1)
  const kind=file.type ? 'image' : ['.md','.markdown'].includes(file.ext) ? 'markdown' :
    ['.html','.htm'].includes(file.ext) ? 'html' :
    ['.txt','.log','.csv','.json','.yaml','.yml'].includes(file.ext) ? 'text' : null
  if (!kind) throw new Failure('这种文件暂不支持在工作台内预览。',415)
  const data=readReference(view,file,new Failure('文件找不到或无法读取，请检查链接和文件位置。',404))
  const id=previewId(index,file,data)
  if (kind==='image') {
    index.files.set(id,file)
    return {name,kind,id}
  }
  text=previewText(data)
  if (kind!=='markdown') return {name,kind,text}
  const {entries,files}=indexImages(view,text,file.parts.slice(0,-1))
  index.sources.set(id,file)
  for (const [imageId,image] of files) index.files.set(imageId,image)
  return {name,kind,text,id,images:entries}
}

export function previewMaterial(doc,id,workspace) {
  const file=previews.get(workspace ?? doc)?.get(id)
  const missing=new Failure('素材不可预览或已变更，请刷新列表。',404)
  if (!file) throw missing
  const {relativePath,type}=file
  const filename=path.join(baseDirectory(doc,workspace),relativePath)
  let fd
  try {
    if (!fs.lstatSync(path.dirname(filename)).isDirectory()) throw missing
    fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    const stat=fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || identifier(materialScope({workspace,doc}),relativePath,stat)!==id) throw missing
    const data=Buffer.alloc(stat.size)
    if (fs.readSync(fd,data)!==data.length) throw missing
    if (!safeContent(type,data)) throw new Failure('素材格式不支持预览。',415)
    return {type,data}
  } catch(e) {
    if (e instanceof Failure) throw e
    throw missing
  } finally { if (fd!==undefined) fs.closeSync(fd) }
}

// Read-only working-copy references. Use paths from the inventory, never a
// caller-supplied path. Only the explicitly selected attachment gets a path
// for a local viewer when it cannot be represented as inline text.
export function readTaskMaterial(workspace,request,{editable=false}={}) {
  const doc={empty:true}
  const {base,items}=materialFiles(doc,workspace)
  if (request.action==='materials') {
    return {materials:items.map(({name,relativePath,size,kind})=>({name,relativePath,size,kind}))}
  }
  const {name}=request
  if (typeof name!=='string' || !name || !name.isWellFormed()) throw new Failure('请选择一份任务素材。')
  const relative=name.replace(/^\.\//,'').normalize()
  const matches=items.filter(i=>(relative.includes('/') ? i.relativePath : i.name).normalize()===relative)
  if (!matches.length) throw new Failure('当前任务中找不到这份素材。',404)
  if (matches.length!==1) throw new Failure('有同名素材，请使用列表中的相对路径。',409)
  const [item]=matches
  const result={name:item.name,relativePath:item.relativePath,kind:item.kind}
  // Keep the version used for ordinary text updates. Only the resolved
  // basename of a shared, editable text asset may reach this API.
  if (editable && item.relativePath==='assets/'+item.name && agentText(item.name) && item.size<=textLimit) {
    return {...result,kind:'text',...agentMaterial({doc,workspace},{name:item.name})}
  }
  if (item.size<=MAX_BYTES && textTypes.has(path.extname(item.name).toLowerCase())) {
    const parts=item.relativePath.split('/')
    const data=readReference({doc,workspace},{parts},new Failure('无法读取这份文本素材，请确认文件为 UTF-8 格式。',415))
    return {...result,kind:'text',text:data.toString('utf8')}
  }
  const filename=path.join(base,item.relativePath)
  const stat=fs.lstatSync(filename,{throwIfNoEntry:false})
  if (!stat?.isFile() || stat.nlink!==1 || fs.realpathSync.native(filename)!==filename ||
      identifier(materialScope({workspace,doc}),item.relativePath,stat)!==item.id) {
    throw new Failure('素材已变化，请重新获取列表。',409)
  }
  return {...result,path:filename}
}

export async function addMaterial(doc,name,req,checkScope,workspace) {
  if (!validName(name)) throw new Failure('请选择不含路径的普通素材文件。')
  const large=new Failure('单个素材不能超过 32 MB。',413)
  if (Number(req.headers['content-length'])>uploadLimit) throw large
  const chunks=[]
  let size=0
  for await (const part of req.iterator({destroyOnReturn:false})) {
    size+=part.length
    if (size>uploadLimit) { req.resume(); throw large }
    chunks.push(part)
  }
  checkScope(true)
  workspace?.library.requireCurrentIndex()
  const file=path.join(materialDirectory(doc,true,workspace),name)
  createMaterial(file,chunks)
  workspace?.library.onFilesChanged?.({paths:[workspace.bound ? file : doc.path]})
  return {name}
}

function createMaterial(filename,chunks) {
  let fd
  try {
    fd=fs.openSync(filename,'wx',0o600)
    for (const part of chunks) fs.writeFileSync(fd,part)
  } catch(e) {
    if (e.code==='EEXIST') throw new Failure('已有同名素材，请重命名后再添加。',409)
    if (fd!==undefined) fs.unlinkSync(filename)
    throw e
  } finally { if (fd!==undefined) fs.closeSync(fd) }
}

export const agentText=name=>validName(name) && name.isWellFormed() && /\.(?:md|markdown|txt)$/i.test(name)

// The agent can edit named text in the shared assets folder only. A legacy
// attachment directory can be previewed in the UI but is never a write target.
export function agentMaterial({doc,workspace},{name,create,version,text}) {
  if (!workspace?.bound) throw new Failure('请先选择任务文件夹。',403)
  if (!agentText(name)) {
    throw new Failure('请提供不含路径的 Markdown 或 TXT 素材文件名。')
  }
  const reading=create===undefined && version===undefined && text===undefined
  const creating=create===true && version===undefined
  const updating=create===undefined && typeof version==='string' && version
  if (!reading) {
    workspace.library.requireCurrentIndex()
    if (!creating && !updating) throw new Failure('请明确新建素材，或提供读取素材时的版本。')
    if (typeof text!=='string' || !text.isWellFormed() || text.includes('\0')) {
      throw new Failure('请提供有效的 UTF-8 素材文本。')
    }
    if (Buffer.byteLength(text)>textLimit) throw new Failure('文本素材不能超过 512 KB。',413)
  }
  const filename=path.join(materialDirectory(doc,creating,workspace),name)
  // A user can open a Markdown asset separately as a reviewable document.
  // That file must not acquire a second, unreviewed write path.
  if (!reading) {
    const entry=fs.lstatSync(filename,{throwIfNoEntry:false})
    const canonical=entry?.isFile() && entry.nlink===1 ? fs.realpathSync.native(filename) : filename
    if (workspace.library.index.some(item=>item.path===canonical)) {
      throw new Failure('该素材已作为文档打开，请在对应文档中提交修改建议。',409)
    }
  }
  const scope=materialScope({doc,workspace})
  const changed=new Failure('素材已更改，请重新读取后再更新。',409)
  function read() {
    if (materialDirectory(doc,false,workspace)!==path.dirname(filename)) throw changed
    const entry=fs.lstatSync(filename,{throwIfNoEntry:false})
    if (!entry) throw new Failure('找不到这份素材。',404)
    if (!entry.isFile() || entry.nlink!==1) throw new Failure('只支持普通文本素材。',403)
    const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    try {
      const stat=fs.fstatSync(fd)
      if (!stat.isFile() || stat.nlink!==1 || stat.ino!==entry.ino || stat.dev!==entry.dev) throw changed
      if (stat.size>textLimit) throw new Failure('文本素材不能超过 512 KB。',413)
      const data=Buffer.alloc(stat.size)
      if (fs.readSync(fd,data)!==data.length) throw changed
      if (!safeContent('text/plain',data)) throw new Failure('这份素材不是有效的 UTF-8 文本。',415)
      const stamp=identifier(scope,name,stat)
      const version=createHash('sha256').update(stamp).update(data).digest('base64url')
      return {version,text:data.toString('utf8'),mode:stat.mode}
    } finally { fs.closeSync(fd) }
  }
  if (creating) {
    createMaterial(filename,[Buffer.from(text)])
  } else {
    const current=read()
    if (reading) return {name,version:current.version,text:current.text}
    if (version!==current.version) throw changed
    if (!(current.mode & 0o222)) throw new Failure('该素材为只读，无法更新。',403)
    if (text===current.text) return {name,version,created:false}
    atomicWrite(filename,text,current.mode,()=>{ if (read().version!==version) throw changed })
  }
  const result=read()
  if (result.text!==text) throw changed
  workspace.library.onFilesChanged?.({paths:[filename]})
  return {name,version:result.version,created:creating}
}
