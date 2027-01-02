import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { codexLink } from './addresses.mjs'
import { currentFileSession } from './sidebar-session.mjs'
import { Failure, sessionKind } from './library.mjs'
import { FileArea } from './workspace.mjs'
import { reviewContext } from './task-review.mjs'
import { containsDirectory } from './task-directories.mjs'
import { changeVisibility, fileVisibility } from './file-visibility.mjs'
import { folderParent, hideFolder, taskFolders } from './recent-folders.mjs'
import { canRenameFolder } from './rename.mjs'
import { requestRelocation } from './move.mjs'
import { askTrash } from './trash.mjs'

const stale=()=>new Failure('文件或任务已变化，请刷新「所有文件」后重试。',409)
const order=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'})

function regular(file) {
  try {
    const entry=fs.lstatSync(file)
    return entry.isFile() && entry.nlink===1 && fs.realpathSync.native(file)===file
  } catch { return false }
}

// Only the native menu receives these paths. A single-file open grants
// access to that file alone, even when other Markdown files are nearby.
function groups(library) {
  const result=new Map(), known=new Set()
  for (const task of taskFolders(library)) {
    known.add(task.folder)
    if (task.taskRemovedAt<task.order) result.set(task.folder,{task,bound:true})
  }
  // Include drafts placed in the current inbox from Finder, without
  // registering them, or bringing a hidden task back into the list.
  const files=library.index.filter(item=>item.path)
  for (const draft of library.draftList(files)) {
    const folder=draft.folder ? path.join(library.draftsPath,draft.folder) : path.dirname(draft.path)
    if (known.has(folder)) continue
    if (draft.folder) result.set(folder,{bound:true})
    else files.push(draft)
  }
  for (const {path:file} of files) {
    const folder=path.dirname(file)
    if (known.has(folder) || result.get(folder)?.bound) continue
    if (!result.has(folder)) result.set(folder,{bound:false,names:new Set()})
    result.get(folder).names.add(path.basename(file))
  }
  return result
}

// Match the menu's task scope, including older folders with more than one
// session owner. Never query Codex just to paint the title bar.
function bindings(app,doc) {
  const owners=new Map(), history=[]
  for (const owner of app.taskOwners(doc)) {
    const [first,...rest]=app.library.sessionOrder(owner)
    if (first) owners.set(first,owner)
    for (const id of rest) history.push([id,owner])
  }
  for (const [id,owner] of history) if (!owners.has(id)) owners.set(id,owner)
  return owners
}

// The file URL is independent of the conversation. Only a live, current
// task can follow a selection to a sibling. Its history is for launch only.
export function restoreFileTask(app,doc,reload=false) {
  const owners=bindings(app,doc)
  const primary=owners.values().next().value
  // A stale window after a restart cannot take over another document.
  if (reload && (primary?.workspace?.activeId ?? primary?.id)!==doc.id) return
  const view=app.current, id=view?.task.data.current
  const owner=owners.get(id) ?? primary
  app.fileSelection={doc,owner:owner?.id}
  if (!reload) {
    // Supersede any older launch still waiting for Codex.
    const order=++app.openOrder
    if (id && owners.get(id)?.id===view.task.id && !view.connecting &&
        view.session.status==='connected' && !view.task.data.detached) {
      app.selectDocument(doc,view.task)
      view.workspace.recordOpen(order)
    }
  }
  return owners.size>0
}

export function fileConnection(app,doc) {
  const selection=app.fileSelection
  const owners=bindings(app,doc)
  const bound=owners.size>0
  const state={bound,status:bound ? 'idle' : 'offline',busy:false,history:[]}
  const view=app.current, id=view?.task.data.current
  if (!id || owners.get(id)?.id!==view.task.id || view.task.data.detached) return state
  if (view.doc===doc) view.workspace.mirror()
  const {status,busy,observing}=view.session
  const binding=view.task.data.sessions.find(s=>s.id===id)
  // The title bar can suggest another chat. Comments always follow the
  // selected file's actual binding, without exposing its URL or thread ID.
  if (selection?.owner===view.task.id && selection.doc===doc && view.doc===doc && !view.connecting &&
      status==='connected' && binding) {
    if (selection.comment?.binding!==binding || selection.comment.path!==doc.path) {
      selection.comment={binding,path:doc.path,token:randomUUID(),sides:new Map()}
    }
    state.commentToken=selection.comment.token
  }
  return {...state,status:view.connecting ? 'connecting' : status,busy,observing,kind:binding && sessionKind(binding)}
}

export function fileCommentTarget(app,local,key,token) {
  const {doc}=local
  if (!token || fileConnection(app,doc).commentToken!==token) throw stale()
  const {owner,comment}=app.fileSelection
  const view=app.views.get(owner), threadId=comment.binding.id
  const stillSelected=()=>app.current===view && app.fileSelection?.comment===comment && app.fileSelection.owner===owner &&
    app.access.get(key)===local && doc.path===comment.path && view.task.data.current===threadId &&
    !view.task.data.detached
  return {view,comment,threadId,stillSelected}
}

const date=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
async function fileSession(app,{operation,docId,choice,hasFileSessions=false},target) {
  const {library}=app, doc=library.opened.get(docId)
  const file=target()
  if (!doc || doc.path!==file) throw stale()
  const owners=bindings(app,doc)
  const preview=operation==='preview'
  const lookup=operation==='sessions' || preview
  const automatic=preview || (operation==='launch' && choice==='recent')
  const kind=choice==='new-ordinary' ? 'ordinary' : choice==='new' ? 'readonly' : undefined
  if (kind && !lookup) {
    // A first-chat menu must not silently become an add-chat menu (or vice versa).
    if (hasFileSessions!==(owners.size>0) || app.fileSelection && app.fileSelection.doc!==doc) throw stale()
  } else if (!lookup && (!owners.size || !automatic && !owners.has(choice))) {
    throw stale()
  }
  const selection=app.fileSelection, order=lookup ? app.openOrder : ++app.openOrder
  const sessions=[...owners].map(([id,owner])=>{
    const entry=library.record(owner).data.sessions.find(s=>s.id===id)
    if (!entry) throw stale()
    return entry
  })
  const labels=new Map(), previous=sessions.map(s=>s.archived)
  if (sessions.length && !kind) {
    try {
      for (const item of await app.bridge.sessionLabels(sessions)) labels.set(item.id,item)
    } catch { /* Local timestamps still identify chats while Codex is offline. */ }
  }
  // A closed primary binding requires a user choice. Do not drop it during
  // sorting or reinterpret a different visible chat as its replacement.
  const closed=labels.get(sessions[0]?.id)?.archived ?? sessions[0]?.archived
  const preferred=automatic && !closed ? await currentFileSession(app,sessions,labels) : undefined
  if (doc.path!==target() || (operation!=='sessions' && (order!==app.openOrder || selection!==app.fileSelection))) throw stale()
  const latest=[...bindings(app,doc)]
  if (latest.length!==owners.size || latest.some(([id,owner],i)=>
    id!==sessions[i].id || owners.get(id).id!==owner.id || sessions[i].archived!==previous[i])) throw stale()
  const choices=sessions.map(s=>{
    const label=labels.get(s.id)
    return {id:s.id,kind:sessionKind(s),title:label?.title || '会话 · '+date.format(s.createdAt)+' · '+s.id.slice(-4),
      project:label?.project===null ? '未加入工程' : label?.project,archived:label?.archived ?? s.archived}
  })
  const rank=s=>s.archived===false ? 0 : s.archived===true ? 2 : 1
  choices.sort((a,b)=>rank(a)-rank(b))
  if (operation==='sessions') return {docId,fileSessions:choices}

  const selected=automatic ? (closed ? undefined :
    choices.find(s=>s.id===preferred && s.archived===false) ?? choices.find(s=>s.archived!==true))
    : choices.find(s=>s.id===choice)
  // Preview the same decision without activating, publishing, or creating a chat.
  if (preview) return {docId,hasFileSessions:choices.length>0,fileTarget:selected}
  if (automatic && !selected) throw new Failure('会话已归档，请手动选择历史会话或新建会话。',409)
  if (selected?.archived) {
    // Viewing an archive must not resume it or replace the current binding.
    const url=app.origin+'/d/'+app.addresses.keyFor('file:'+docId)+'/'
    return {docId,url:codexLink(selected.id,url)}
  }
  const current=library.open({docId})
  const task=selected ? library.record(owners.get(selected.id)) : app.taskFor(current).task
  const fileLaunch={docId,validate() {
    if (order!==app.openOrder || selection!==app.fileSelection || doc.path!==target()) throw stale()
  }}
  const v=await app.openSelection(current,task,{id:selected?.id,archived:selected?.archived,
    startNew:!!kind && hasFileSessions,fileLaunch,kind})
  if (v.doc.id!==docId || order!==app.openOrder || selection!==app.fileSelection || doc.path!==file) throw stale()
  if (!app.link(v)) throw new Failure(v.session.message || '暂时无法打开 Codex，请稍后再试。',503)
  // A file browsed before restart may differ from the task's active
  // document. Its explicit launch can now establish the Files selection.
  if (!selection) app.fileSelection={doc:current,owner:task.id}
  else if (selection.doc===current) selection.owner=task.id
  // The editor may have saved a sibling since this task last appeared in Codex.
  v.workspace.mirror()
  return {...app.present(v,false,order),fileTarget:selected}
}

// The native catalog uses each project's default root only. Extra roots
// used to resolve conversation ownership must not expand the file catalog.
async function projectFiles(app,ignored) {
  const {library}=app, area=new FileArea(library)
  try {
    const projects=await app.projects()
    app.fileRoots=new Set(projects.map(p=>p.path).filter(p=>library.validProjectPath(p)))
  } catch {
    // A disconnected Codex must not prevent browsing local files.
    app.fileRoots ??= new Set(library.projectPath ? [library.projectPath] : [])
  }
  const defaults=app.fileRoots, roots=new Set(), files=new Map()
  const index=library.index, known=groups(library)
  // A name rule on a visible ancestor must also stop an independently
  // listed project before it gets scanned. Keep these roots display-only.
  for (const folder of known.keys()) {
    const {taskRoot,branch}=localLocation(folder,defaults,known)
    if (taskRoot || branch) ignored.localRoots.add(taskRoot ?? branch)
  }
  // A nested project may be a separate root under an ignored directory.
  const pending=[...defaults].filter(folder=>!ignored.hidden(folder))
  // Keep filesystem work bounded. Never read Markdown content or follow
  // links during discovery, even when a directory changes mid-scan.
  while (pending.length) {
    await Promise.all(pending.splice(-8).map(async folder=>{
      let entries
      try {
        area.checkedFolder(folder)
        entries=await fs.promises.readdir(folder,{withFileTypes:true})
      } catch { return }
      if (defaults.has(folder)) roots.add(folder)
      const names=new Set()
      for (const entry of entries) {
        // Skip ignored subtrees before reading their contents. There are no
        // implicit exclusions for dependencies or reference material.
        if (entry.isDirectory() && entry.name!=='.git') {
          const dir=path.join(folder,entry.name)
          if (!defaults.has(dir) && !ignored.folder(dir,entry.name)) pending.push(dir)
        } else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) {
          const file=path.join(folder,entry.name)
          if (!ignored.file(file,entry.name) && regular(file)) names.add(entry.name)
        }
      }
      if (names.size) files.set(folder,names)
    }))
  }
  return {roots,files,known,index}
}

// Project roots stay independent, even inside another project or task.
// For other known files use the outer task, or group loose paths within
// one location (e.g. Desktop, Documents or a mounted volume).
const locations=new Set([homedir(),'/Volumes','/Users','/private','/'])
function localLocation(folder,projects,known) {
  let taskRoot,branch
  for (let dir=folder;;dir=path.dirname(dir)) {
    if (projects.has(dir)) return {}
    if (known.get(dir)?.bound) taskRoot=dir
    if (!branch && locations.has(path.dirname(dir))) branch=dir
    if (dir===path.dirname(dir)) break
  }
  return {taskRoot,branch}
}

function commonParent(first,folder) {
  let parent=first ?? folder
  while (folder!==parent && !folder.startsWith(parent+path.sep) && parent!==path.dirname(parent)) {
    parent=path.dirname(parent)
  }
  return parent
}

function directoryTree(roots,local,rows) {
  const folders=[], nodes=new Map()
  function node(folder) {
    if (nodes.has(folder)) return nodes.get(folder)
    const row=rows.get(folder) ?? {path:folder,name:path.basename(folder),bound:false,
      manageable:false,removable:false,documents:[]}
    row.directories=[]
    nodes.set(folder,row)
    if (roots.has(folder) || local.has(folder)) {
      row.inProject=roots.has(folder)
      folders.push(row)
    } else {
      const parent=node(path.dirname(folder))
      row.inProject=parent.inProject
      parent.directories.push(row)
    }
    return row
  }
  for (const root of roots) node(root)
  for (const folder of rows.keys()) node(folder)
  const byName=(a,b)=>order.compare(a.name,b.name) || order.compare(a.path,b.path)
  for (const row of nodes.values()) row.directories.sort(byName)
  return roots.size ? folders.sort((a,b)=>Number(roots.has(b.path))-Number(roots.has(a.path)) || byName(a,b)) : folders
}

export async function allFiles(app,docId) {
  const revision=app.visibilityRevision, ignored=fileVisibility(app)
  const {roots,files,known,index}=await projectFiles(app,ignored)
  // The native window coalesces refreshes. Do not publish a scan that was
  // already in progress when an ignore, restore or file operation completed.
  const {library}=app
  if (revision!==app.visibilityRevision || index!==library.index) return allFiles(app,docId)
  const rows=new Map(), tasks=new Map(), loose=new Map()
  for (const folder of new Set([...known.keys(),...files.keys()])) {
    if (ignored.hidden(folder)) continue
    const {task,bound=false,names}=known.get(folder) ?? {}
    const area=new FileArea(library,folder,bound)
    const documents=new Set(files.get(folder))
    try {
      if (!bound || !files.has(folder)) {
        for (const name of bound ? area.names(folder) : names ?? []) {
          const file=path.join(folder,name)
          if (!documents.has(name) && !ignored.file(file,name) && regular(file)) documents.add(name)
        }
      }
    } catch { continue }
    if (!bound && !documents.size) continue
    const {taskRoot,branch}=known.has(folder) ? localLocation(folder,roots,known) : {}
    if (taskRoot) tasks.set(taskRoot,branch)
    else if (branch) loose.set(branch,commonParent(loose.get(branch),folder))
    rows.set(folder,{path:folder,name:path.basename(folder),
      bound,manageable:canRenameFolder(area),removable:!!task,documents:[...documents].sort(order.compare)})
  }
  // A loose file can already show the real parent of a task. Keep the
  // task's actions there, without nesting private drafts under user files.
  const local=new Set(loose.values())
  for (const [task,branch] of tasks) {
    const parent=loose.get(branch)
    if (!parent || !task.startsWith(parent+path.sep) || library.isDraftTask(task)) local.add(task)
  }
  const folders=directoryTree(roots,local,rows)
  for (const row of folders) {
    if (!row.inProject) row.parent=folderParent(row.path,app.recentRoots,library)
  }
  app.catalogFiles=files
  app.fileTree=folders
  app.ignoredPaths=ignored.entries
  // The editor follows a rename or move by ID, never by a reused filename.
  const current=docId && library.index.find(item=>item.id===docId)
  const catalog={folders,ignoredPaths:ignored.entries}
  return docId ? {...catalog,docId,path:current?.path,
    hasFileSessions:!!current?.path && bindings(app,library.opened.get(docId) ?? current).size>0} : catalog
}

// Revalidate both the requested row and its scope, including when a native
// move picker or a trash confirmation comes back after another operation.
export function manageFile(app,selection) {
  const {operation,path:file,folder,name}=selection ?? {}
  if (typeof file!=='string' || typeof folder!=='boolean') throw stale()
  // A global restore uses only the literal rule name, never a filesystem path.
  if (operation==='restoreGlobal') return changeVisibility(app,selection)
  if (!path.isAbsolute(file)) throw stale()
  if (operation==='ignore' || operation==='ignoreGlobal' || operation==='restore') return changeVisibility(app,selection)
  const {library}=app, dir=folder ? file : path.dirname(file)
  const openFile=path=>{
    const doc=library.open({path})
    if (selection.docId && selection.docId!==doc.id) throw stale()
    const key=app.addresses.keyFor('file:'+doc.id)
    return {docId:doc.id,url:app.origin+'/d/'+key+'/',hasFileSessions:restoreFileTask(app,doc)}
  }
  // A native picker may grant access to a single file outside the catalog.
  if (operation==='openPicked' && !folder) {
    if (selection.docId || !regular(file)) throw stale()
    return openFile(file)
  }
  // Discovery authorizes only the exact document shown in this window.
  // A project or intermediate folder never becomes a task implicitly.
  const lookup=()=>groups(library).get(dir) ??
    (!folder && app.catalogFiles?.get(dir)?.has(path.basename(file)) ? {bound:false} : undefined)
  const group=lookup()
  if (!group) throw stale()
  const workspace=new FileArea(library,dir,group.bound)
  const target=()=>{
    const latest=lookup()
    if (!latest || latest.bound!==group.bound || latest.task?.owner.id!==group.task?.owner.id) throw stale()
    if (group.bound) workspace.checkedFolder(dir)
    if (folder) {
      if (!canRenameFolder(workspace)) throw stale()
    } else {
      const leaf=path.basename(file)
      if (!app.catalogFiles?.get(dir)?.has(leaf) &&
          (group.bound ? workspace.documentPath(dir,leaf,false)!==file : !latest.names?.has(leaf))) throw stale()
      if (!regular(file)) throw stale()
    }
    return file
  }
  if (operation==='remove' && folder && group.task) {
    workspace.checkedFolder(dir)
    hideFolder(library,group.task,true)
    return {ok:true}
  }
  if (operation==='open' && !folder) {
    if (selection.docId && !library.index.some(item=>item.id===selection.docId && item.path===file)) throw stale()
    return openFile(target())
  }
  if (!folder && (operation==='sessions' || operation==='preview' || operation==='launch')) {
    return fileSession(app,selection,target)
  }
  // The catalog has no active document. Use the same guarded relocations,
  // native confirmations and metadata updates as the workbench.
  const source={workspace,doc:{empty:true},catalogTarget:target}
  const body={previous:path.basename(file),name}
  if (operation==='trash') return askTrash(app,source,folder,body)
  if (!['move','rename'].includes(operation)) throw stale()
  requestRelocation(app,source,operation+(folder?'folder':'document'),body)
  return {ok:true}
}

// Keep each editor pinned to its original file even if the sidebar changes
// documents. The page receives a status, not a task URL or Codex identifiers.
export function localFileView(app,key,id) {
  const {library}=app
  let view=app.access.get(key)
  if (!view) {
    const doc=library.open({docId:id,background:true})
    view={local:true,doc,key,url:app.origin+'/d/'+key+'/',workspace:new FileArea(library)}
    app.access.set(key,view)
  }
  const {doc,workspace}=view
  if (!doc.path) throw new Failure('这篇文档已移到废纸篓，请返回「所有文件」。',404)
  const folder=path.dirname(doc.path)
  workspace.folder=folder
  workspace.bound=library.isDraftTask(folder) || library.index.some(item=>
    item.workspace?.folder===folder && !item.workspace.single && !item.workspace.closed)
  // A catalog path alone cannot authorize a parent. Only the selected,
  // registered member can use the same task as review. Ambiguous roots
  // stay file-only. Keep this FileArea stable for preview IDs.
  if (!workspace.bound && app.fileSelection?.doc===doc) {
    const root=reviewContext(app,view)?.workspace.folder
    if (root && !library.index.some(({workspace:w})=>w && !w.single && !w.closed && w.folder!==root &&
        w.members.includes(id) && containsDirectory(w.folder,folder))) {
      workspace.folder=root
      workspace.bound=true
    }
  }
  return view
}
