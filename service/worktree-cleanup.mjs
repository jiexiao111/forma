import fs from 'node:fs'
import path from 'node:path'
import {atomicWrite} from './library.mjs'
import {applyFileChanges} from './workspace.mjs'
import {identifyWorktree,observedTree,unregisteredWorktrees,confirmedMissing,confirmedEmpty} from './worktree-identity.mjs'

const journal=library=>path.join(library.home,'pending-worktree-cleanup.json')
const entry=file=>fs.lstatSync(file,{throwIfNoEntry:false})
const within=(file,folder)=>file?.startsWith(folder+path.sep)
const sameTree=(a,b)=>a && b && a.root===b.root && a.rootId===b.rootId && a.commonId===b.commonId

// Learn legacy locations only while the original file and both Git pointers
// are available. Never infer a vanished checkout from its name or siblings.
function discover(library) {
  const patches=new Map(), folders=new Map()
  const identify=dir=>{
    if (!folders.has(dir)) folders.set(dir,identifyWorktree(dir))
    return folders.get(dir)
  }
  for (const item of library.index) {
    const patch={}, w=item.workspace
    if (item.path) {
      try {
        const tree=observedTree(item.worktree,path.dirname(item.path),identify)
        if (tree!==item.worktree && (tree===null || entry(item.path)?.isFile())) patch.worktree=tree
      } catch { /* Unavailable files remain unclassified. */ }
    }
    if (w && !w.closed) {
      const tree=observedTree(w.worktree,w.folder,identify)
      if (tree!==w.worktree) patch.workspace={...w,worktree:tree}
    }
    if ('worktree' in patch || patch.workspace) patches.set(item,patch)
  }
  if (patches.size) library.updateWorktreeRecords(patches)
}

// Only retire the task when its own directory and every member agree. A
// mixed binding must not become exclusive just because we pruned a member.
function exclusive(w,records) {
  if (w.shared || w.closed || !w.worktree || w.activeId!=null && !w.members.includes(w.activeId)) return false
  return w.members.every(id=>{
    const file=records.get(id)
    return within(file?.path,w.folder) && sameTree(file.worktree,w.worktree)
  })
}

function busy(app,id) {
  const view=app.views.get(id)
  return app.generating.has(id) || view?.connecting || view?.directoryCheck?.running ||
    view?.checking.size || view?.session.busy || app.fileSelection?.pending &&
    (app.fileSelection.owner===id || app.fileSelection.doc.id===id)
}

function plan(app,unregistered,previous) {
  const {index}=app.library, records=new Map(index.map(item=>[item.id,item]))
  const seen=new Set(), files=new Set(), tasks=new Set(), removed=new Set(), reset=new Set(), patches=new Map()
  const owners=new Map()
  function twice(kind,id,file,tree) {
    const key=JSON.stringify([kind,id,file,tree])
    seen.add(key)
    return previous.has(key)
  }
  for (const {id,path:file,worktree,workspace:w} of index) {
    if (w && !w.closed && !w.single) owners.set(w.folder,(owners.get(w.folder) ?? 0)+1)
    if (file && unregistered.has(worktree) && confirmedMissing(worktree,file) &&
        twice('file',id,file,worktree) && !busy(app,id)) files.add(id)
  }
  // A conversation may be hosted by a different record than its last
  // document. Defer both sides of an in-flight selection or binding.
  for (const {id,workspace:w} of index) {
    if (w && busy(app,id)) for (const member of w.members) files.delete(member)
  }
  for (const item of index) {
    const {id,workspace:w}=item, file=files.has(id)
    const patch={}
    if (file) Object.assign(patch,{path:undefined,name:undefined,worktree:undefined,
      draftRoot:undefined,attachmentFolder:undefined})
    if (w) {
      const members=w.members.filter(member=>!files.has(member))
      const dedicated=(w.single || owners.get(w.folder)===1) && exclusive(w,records)
      const gone=dedicated && unregistered.has(w.worktree) && (w.single ?
        w.members.some(member=>files.has(member)) : confirmedEmpty(w.worktree,w.folder))
      if (gone && (w.single || twice('task',id,w.folder,w.worktree)) && !members.length &&
          !busy(app,id) && (w.single || !index.some(r=>within(r.path,w.folder) && !files.has(r.id)))) {
        tasks.add(id)
        Object.assign(patch,{workspace:undefined,ordinaryThreadId:undefined,ordinaryThreadIds:undefined,threadIds:[]})
      } else if (members.length!==w.members.length || files.has(w.activeId)) {
        patch.workspace={...w,members}
        if (!dedicated && w.worktree) patch.workspace.shared=true
        if (files.has(w.activeId)) {
          patch.workspace.activeId=null
          reset.add(id)
        }
      }
    }
    if (file && !w || tasks.has(id) && (file || !item.path)) {
      removed.add(id)
      tasks.add(id)
    } else if (Object.keys(patch).length) patches.set(item,patch)
  }
  return {seen,files,tasks,removed,reset,patches}
}

function privatePath(home,...parts) {
  const file=path.join(home,...parts)
  let parent=home
  for (const part of parts.slice(0,-1)) {
    parent=path.join(parent,part)
    const stat=entry(parent)
    if (stat && !stat.isDirectory()) throw Error('Forma 私有目录已变化。')
  }
  const stat=entry(file)
  if (stat && (!stat.isFile() || stat.nlink!==1)) throw Error('Forma 私有记录已变化。')
  return stat && file
}

// Only known private files are eligible. Never recursively erase a session
// directory or touch the original Markdown, the Git repository or Codex.
function detach(data,file,task) {
  if (file) {
    data.pending=[]
    data.sources=[]
    delete data.accepting
    delete data.specOrigins
    delete data.decisionParts
  }
  if (task) {
    data.current=null
    data.sessions=[]
    delete data.detached
    delete data.unlinkedReadonly
    delete data.initialProjectId
  }
}

function purge(library,{id,file,task,reset,removed}) {
  const {home}=library, doc=library.opened.get(id)
  const record=privatePath(home,'Records',id+'.json')
  if (removed) {
    if (record) fs.unlinkSync(record)
  } else if (record && (file || task)) {
    const data=doc?.data ?? JSON.parse(fs.readFileSync(record,'utf8'))
    detach(data,file,task)
    atomicWrite(record,JSON.stringify(data))
  }
  library.cleanupBlocked.delete(id)
  if (task || reset) {
    const copy=privatePath(home,'Sessions',id,'current.md')
    if (copy) fs.unlinkSync(copy)
  }
  if (removed) {
    const instructions=privatePath(home,'Sessions',id,'AGENTS.md')
    if (instructions) fs.unlinkSync(instructions)
    try { fs.rmdirSync(path.join(home,'Sessions',id)) }
    catch (error) { if (!['ENOENT','ENOTEMPTY'].includes(error.code)) throw error }
  }
}

// The index is the commit point. An interrupted sweep can finish private
// housekeeping after restart, but never replay a removal against a new index.
export function finishCleanup(app,retry=false) {
  const {library}=app, pending=journal(library)
  if (!privatePath(library.home,path.basename(pending))) return []
  const rows=JSON.parse(fs.readFileSync(pending,'utf8'))
  const records=new Map(library.index.map(item=>[item.id,item]))
  const files=new Set(),tasks=new Set(), work=[]
  for (const row of rows) {
    const {id}=row, item=records.get(id)
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw Error('无法核实清理记录。')
    if (row.removed!==(!item)) continue
    const file=row.file && !item?.path
    const task=row.task && !item?.workspace && !item?.threadIds?.length
    const reset=row.reset && item?.workspace?.activeId===null
    if (file) files.add(id)
    if (task) tasks.add(id)
    if (!file && !task && !reset) continue
    work.push({id,file,task,reset,removed:!item})
    // A failed write for one ID must not reattach a retired chat when a
    // different, surviving draft is opened before the next sweep.
    const doc=library.opened.get(id)
    if (doc) {
      detach(doc.data,file,task)
      if (file) { doc.sources.clear(); doc.synced=null }
      if (task || reset) delete doc.published
    } else if (item && (file || task)) library.cleanupBlocked.add(id)
  }
  const errors=[],failed=[]
  try { app.addresses.retire(files,tasks) } catch (error) { errors.push(error) }
  const retryAddresses=errors.length>0
  for (const row of work) {
    try { purge(library,row) }
    catch (error) { failed.push(row); errors.push(error) }
  }
  if (errors.length) {
    const remaining=retryAddresses ? work : failed
    atomicWrite(pending,JSON.stringify(remaining))
    if (retry) return remaining
    throw new AggregateError(errors,errors[0].message)
  }
  fs.unlinkSync(pending)
  return []
}

function commit(app,{files,tasks,removed,reset,patches},remaining) {
  const {library}=app
  if (!files.size && !tasks.size) return
  const paths=library.index.filter(item=>files.has(item.id)).map(item=>item.path)
  const rows=[...new Set([...files,...tasks,...reset])].map(id=>({
    id,file:files.has(id),task:tasks.has(id),reset:reset.has(id),removed:removed.has(id)
  }))
  atomicWrite(journal(library),JSON.stringify([...remaining,...rows]))
  library.updateWorktreeRecords(patches,removed)
  for (const id of tasks) {
    const view=app.views.get(id)
    if (!view) continue
    clearTimeout(view.fallback)
    for (const thread of view.watching.keys()) app.bridge.forget?.(thread)
    view.watching.clear()
    app.views.delete(id)
    if (view===app.current) app.current=null
  }
  for (const [key,view] of app.access) if (files.has(view.doc.id)) app.access.delete(key)
  if (files.has(app.fileSelection?.doc.id) || tasks.has(app.fileSelection?.owner)) delete app.fileSelection
  delete app.fileTree
  delete app.catalogFiles
  try { finishCleanup(app) }
  finally {
    library.onFilesChanged?.({paths})
    applyFileChanges(app,patches,new Map([...reset].map(id=>[id,null])))
    // The native file-change notification refreshes recents and reruns
    // the current search without opening or switching any documents.
    app.notify?.({event:'renamed'})
  }
}

export async function sweepWorktrees(app) {
  const {library}=app
  library.requireCurrentIndex()
  const remaining=finishCleanup(app,true)
  discover(library)
  const trees=new Set()
  for (const item of library.index) {
    if (item.worktree) trees.add(item.worktree)
    if (item.workspace?.worktree) trees.add(item.workspace.worktree)
  }
  const unregistered=await unregisteredWorktrees(trees)
  if (app.closed) return
  library.requireCurrentIndex()
  const result=plan(app,unregistered,app.missingWorktrees ?? new Set())
  app.missingWorktrees=result.seen
  commit(app,result,remaining)
}
