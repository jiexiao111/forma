import fs from 'node:fs'
import path from 'node:path'
import {homedir} from 'node:os'
import {Failure} from './failure.mjs'
import {containsDirectory} from './task-directories.mjs'
import {applyFileChanges} from './workspace.mjs'

const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})
const within=(file,root)=>file===root || file?.startsWith(root+path.sep)
const occupied=()=>new Failure('名称已被使用，请换个名字。',409)
const same=(a,b)=>a && b && a.ino===b.ino && a.dev===b.dev

export function canRenameFolder({folder,bound,library}) {
  return bound && !library.isDraftRoot(folder) && !within(library.home,folder) &&
    !within(homedir(),folder) && path.dirname(folder)!==path.parse(folder).root
}

// Rows identify a file by its directory and name together. Two rows can
// have the same basename even when one of them is the active document.
export function documentTarget({workspace,doc},name,directoryKey) {
  if (!workspace.bound || workspace.library.isDraftRoot(workspace.folder)) {
    if (doc.empty || name!==doc.name || (directoryKey!==undefined && directoryKey!=='root')) {
      throw new Failure('只能操作已打开的文档。',403)
    }
    return doc.path
  }
  return workspace.documentPath(workspace.resolveDirectory(directoryKey),name,false)
}

export function renameTarget(library,{source,folder},input) {
  const name=typeof input==='string' ? input.trim() : ''
  if (!name) throw new Failure(folder?'请输入文件夹名称。':'请输入文档名称。')
  if (name.startsWith('.') || /[\\/:\x00-\x1f\x7f]/.test(name) || !name.isWellFormed()) {
    throw new Failure('名称不能以点开头，也不能包含斜杠、反斜杠或冒号。')
  }
  const result=folder || /\.(md|markdown)$/i.test(name) ? name : name+path.extname(source)
  if (Buffer.byteLength(result)>255) throw new Failure('名称太长，请缩短后重试。')
  const target=path.join(path.dirname(source),result)
  if (folder && library.isDraftTask(source) && !library.isDraftTask(target)) {
    throw new Failure('这个名称留给素材目录使用，请换个名字。')
  }
  return target
}

// Reserve an absent destination exclusively before the POSIX rename. Never
// replace a pre-existing file or even an empty directory. A case-only rename
// on a case-insensitive volume already resolves to the same directory entry.
function move(from,to,isDirectory) {
  const parent=path.dirname(to)
  if (fs.realpathSync.native(parent)!==parent) throw new Failure('目标目录已变化，请重新选择。',409)
  const existing=stat(to)
  if (existing) {
    if (!same(stat(from),existing) || existing.isSymbolicLink()) throw occupied()
    fs.renameSync(from,to)
    return
  }
  try {
    if (isDirectory) fs.mkdirSync(to,{mode:0o700})
    else fs.writeFileSync(to,'',{flag:'wx',mode:0o600})
  } catch(e) {
    if (e.code==='EEXIST') throw occupied()
    throw e
  }
  const reserved=stat(to)
  try { fs.renameSync(from,to) }
  catch(e) {
    const entry=stat(to)
    if (same(entry,reserved) && (isDirectory || entry.size===0)) {
      if (isDirectory) fs.rmdirSync(to)
      else fs.unlinkSync(to)
    }
    throw e
  }
}

// An explicit move can register a document before it is opened. Only the
// closest bound task receives it, including all bindings of that same root.
function destinationTaskFolder(library,dir) {
  let root
  for (const {workspace:w} of library.fileIndex) {
    if (!w || w.closed || w.single || library.isDraftRoot(w.folder)) continue
    if (containsDirectory(w.folder,dir) && (!root || w.folder.length>root.length)) root=w.folder
  }
  return root
}

// A document and the chat that first created it can share the same record.
// Move the document's path and review history, but keep each folder's chat
// and its selection independent, even across a restart.
function transferDocument(view,source,target,patches,staged,switches) {
  const {workspace}=view, {library}=workspace
  const record=library.index.find(r=>r.path===source)
  if (!record) return // An unopened sibling has no Forma metadata yet.
  const from=path.dirname(source), to=path.dirname(target), id=record.id
  const destination=destinationTaskFolder(library,to)
  // Entering a separately bound child leaves the parent task even though
  // the new path is still inside its directory tree.
  const enteringTask=destination && !containsDirectory(destination,from)
  let adjacent
  for (const owner of library.fileIndex) {
    // A legacy flat draft may have a chat but no explicit workspace.
    const w=owner.workspace ?? (owner.id===id && library.isDraftRoot(from)
      ? {folder:from,single:true,activeId:id,members:[id]} : null)
    if (!w || w.closed) continue
    let binding
    if (containsDirectory(w.folder,from) && (w.activeId===id || w.members.includes(id))) {
      if ((w.single || library.isDraftRoot(from)) && w.activeId===id) {
        // A separately opened file follows its own move. This does not
        // authorize listing any other document in the destination.
        binding={...w,folder:to,single:true,members:[id]}
      } else if (enteringTask || !containsDirectory(w.folder,to)) {
        binding={...w,members:w.members.filter(member=>member!==id)}
        if (w.activeId===id) {
          if (adjacent===undefined) adjacent=workspace.adjacent(source,staged) ?? null
          binding.activeId=adjacent?.id ?? null
          if (adjacent && !binding.members.includes(adjacent.id)) binding.members.push(adjacent.id)
          switches.set(owner.id,adjacent)
        }
      }
    } else if (w.folder===destination && !w.single && !w.members.includes(id)) {
      binding={...w,members:[...w.members,id]}
    }
    if (binding) patches.set(owner,{...patches.get(owner),workspace:binding})
  }
}

// An outer task may have selected files in a separately bound subtree.
// Once that subtree leaves its scope, keep the outer chat but never let
// it follow the selected document. Only registered files join the moved task.
function transferSubtree(library,source,target,patches,switches) {
  const leaving=new Map()
  for (const [record,patch] of patches) if (patch.path) leaving.set(record.id,record.path)
  const transferred=new Map()
  for (const owner of library.fileIndex) {
    const w=owner.workspace
    if (!w || w.single || w.closed || within(w.folder,source) ||
        !containsDirectory(w.folder,source) || containsDirectory(w.folder,target)) continue
    const members=w.members.filter(id=>!leaving.has(id))
    if (members.length===w.members.length) continue
    const workspace={...w,members}
    if (leaving.has(w.activeId)) {
      workspace.activeId=null
      switches.set(owner.id,null)
    }
    patches.set(owner,{...patches.get(owner),workspace})
    for (const id of w.members) {
      if (!leaving.has(id)) continue
      const root=destinationTaskFolder(library,path.dirname(leaving.get(id)))
      if (!within(root,source)) continue
      if (!transferred.has(root)) transferred.set(root,new Set())
      transferred.get(root).add(id)
    }
  }
  for (const [owner,patch] of patches) {
    const w=patch.workspace, ids=transferred.get(owner.workspace?.folder)
    if (ids && w && !w.single && !w.closed) w.members=[...new Set([...w.members,...ids])]
  }
}

export function relocate(app,view,{source,folder,dev,ino,ctimeNs},target) {
  if (target===source) return
  const {library}=app, name=path.basename(target)
  const moving=path.dirname(source)!==path.dirname(target)
  const existing=stat(target)
  if (existing && (moving || !same(stat(source),existing))) throw occupied()
  const affected=p=>p===source || (folder && within(p,source))
  const moved=p=>target+p.slice(source.length)
  const patches=new Map(), switches=new Map(), staged=[]
  for (const record of library.fileIndex) {
    const patch={}
    if (record.path && affected(record.path)) {
      patch.path=moved(record.path)
      if (!folder) patch.name=name
      if (moving && library.isDraftTask(path.dirname(patch.path))) patch.draftRoot=path.dirname(path.dirname(patch.path))
    } else if (record.path && (record.path===target || (folder && within(record.path,target)))) throw occupied()
    if (folder && record.workspace) {
      const old=record.workspace.folder
      if (affected(old)) patch.workspace={...record.workspace,folder:moved(old)}
      const {display,history}=record.workspace
      if (display && affected(display.folder)) {
        patch.workspace??={...record.workspace}
        patch.workspace.display={...display,folder:moved(display.folder)}
      }
      if (history?.some(item=>affected(item.folder))) {
        patch.workspace??={...record.workspace}
        patch.workspace.history=history.map(item=>affected(item.folder) ? {...item,folder:moved(item.folder)} : item)
      }
      else if (within(old,target)) throw occupied()
    }
    if (Object.keys(patch).length) patches.set(record,patch)
  }
  const item=!folder && library.index.find(r=>r.path===source)
  const standalone=item && (!view.workspace.bound || library.isDraftRoot(path.dirname(source)) ||
    library.fileIndex.some(r=>r.workspace?.single && r.workspace.activeId===item.id))
  if (standalone) {
    const old=path.parse(source).name+'.assets'
    if (moving) {
      // Do not accidentally adopt an unrelated standalone attachment library.
      if (stat(path.join(path.dirname(target),item.attachmentFolder ?? old))) throw occupied()
    } else if (!item.attachmentFolder) {
      if (stat(path.join(path.dirname(source),old))?.isDirectory()) patches.get(item).attachmentFolder=old
      else if (stat(path.join(path.dirname(source),path.parse(name).name+'.assets'))) throw occupied()
    }
  }
  try {
    if (folder) transferSubtree(library,source,target,patches,switches)
    else if (moving) transferDocument(view,source,target,patches,staged,switches)
  } catch (error) {
    library.discardStaged(staged)
    throw error
  }
  library.commitFileOperation({file:source,target,dev,ino},patches,staged,()=>{
    // Reading an adjacent document can take time. Recheck the source just
    // before committing, even when it has been replaced at the same path.
    const latest=fs.lstatSync(source,{bigint:true,throwIfNoEntry:false})
    if (!latest || latest.dev!==dev || latest.ino!==ino || latest.ctimeNs!==ctimeNs ||
        fs.realpathSync.native(source)!==source) {
      throw new Failure('文件或任务已变化，请重新打开列表后再试。',409)
    }
    try { move(source,target,folder) }
    catch (error) {
      if (error.code==='EXDEV') throw new Failure('请在同一磁盘中选择目标文件夹，原位置已保留。')
      throw error
    }
  },()=>move(target,source,folder))
  applyFileChanges(app,patches,switches)
}
