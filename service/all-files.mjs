import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { codexLink } from './addresses.mjs'
import { currentFileSession } from './sidebar-session.mjs'
import { Failure, sessionKind } from './library.mjs'
import { FileArea, Workspace, validName } from './workspace.mjs'
import { reviewContext } from './task-review.mjs'
import { containsDirectory, documentFolderName } from './task-directories.mjs'
import { catalogRoots } from './file-catalog.mjs'
import { changeVisibility, fileVisibility } from './file-visibility.mjs'
import { folderParent, hideFolder, taskFolders } from './recent-folders.mjs'
import { canRenameFolder } from './rename.mjs'
import { requestRelocation } from './move.mjs'
import { askTrash } from './trash.mjs'

const stale=()=>new Failure('文件或任务已变化，请刷新「所有文件」后重试。',409)
function directoryKey(folder) {
  const {dev,ino}=fs.statSync(folder,{bigint:true})
  return 'directory-'+dev+'-'+ino
}

const order=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'})

function regular(file) {
  try {
    const entry=fs.lstatSync(file)
    return entry.isFile() && entry.nlink===1 && fs.realpathSync.native(file)===file
  } catch { return false }
}

// A credential record may host several independent editors. Match the
// document against each editor's own directory and membership, even when
// another editor on that record was the last one brought to the front.
export function fileBindings(library,doc,{picked=false}={}) {
  const matches=[],fallback=[]
  if (!doc.path) return new Map()
  const folder=path.dirname(doc.path), drafts=library.isDraftRoot(folder)
  for (const owner of library.index) {
    if (!owner.threadIds?.length || library.cleanupBlocked.has(owner.id)) continue
    for (const id of owner.threadIds) {
      const board=library.boards.get(id)
      if (board?.recordId!==owner.id) continue
      const w=board.workspace
      if (w.closed || !w.folder) continue
      const direct=w.folder===folder, member=w.members.includes(doc.id)
      const entry={id,owner,primary:id===owner.threadIds[0],order:w.openOrder ?? 0}
      if (w.single || drafts || library.isDraftRoot(w.folder)) {
        if (direct && member) matches.push(entry)
        // An explicit native menu pick can reuse a loose-file chat. A
        // passive title, preview or catalog click cannot grant this access.
        else if (picked && direct && !drafts && w.single && w.activeId) fallback.push(entry)
      } else if (direct || member && containsDirectory(w.folder,folder)) {
        matches.push(entry)
      }
    }
  }
  const candidates=matches.length ? matches : fallback
  candidates.sort((a,b)=>Number(b.primary)-Number(a.primary) || b.order-a.order)
  return new Map(candidates.map(({id,owner})=>[id,owner]))
}

// The file URL is independent of the conversation. Only a live, current
// task can follow a selection to a sibling. Its history is for launch only.
export function restoreFileTask(app,doc,reload=false) {
  const owners=fileBindings(app.library,doc)
  const primary=owners.keys().next().value
  // A stale window after a restart cannot take over another document.
  if (reload && app.library.boards.get(primary)?.workspace.activeId!==doc.id) return
  const view=app.current, id=view?.task.data.current
  const threadId=owners.has(id) ? id : primary
  const owner=owners.get(threadId) ?? app.offlineOwner(doc)
  app.fileSelection={doc,owner:owner?.id,threadId}
  if (!reload) {
    // Supersede any older launch still waiting for Codex.
    const order=++app.openOrder
    if (id && owners.get(id)?.id===view.task.id && !view.connecting &&
        view.session.status==='connected' && !view.task.data.detached) {
      app.selectDocument(doc,view.task,id)
      view.workspace.recordOpen(order)
    }
  }
  return owners.size>0
}

export function fileConnection(app,doc) {
  const selection=app.fileSelection
  const owners=fileBindings(app.library,doc)
  const bound=owners.size>0
  const state={bound,status:bound ? 'idle' : 'offline',busy:false,history:[]}
  const view=app.current, id=view?.task.data.current
  if (!id || owners.get(id)?.id!==view.task.id || view.task.data.detached) return state
  if (view.doc===doc) view.workspace.mirror()
  const {status,busy,observing}=view.session
  const binding=view.task.data.sessions.find(s=>s.id===id)
  // The title bar can suggest another chat. Comments always follow the
  // selected file's actual binding, without exposing its URL or thread ID.
  if (selection?.owner===view.task.id && selection.threadId===id && selection.doc===doc && view.doc===doc && !view.connecting &&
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

function folderBindings(library,folder) {
  const matches=[]
  for (const owner of library.index) {
    if (library.cleanupBlocked.has(owner.id)) continue
    for (const id of owner.threadIds ?? []) {
      const board=library.boards.get(id), w=board?.workspace
      if (board?.recordId===owner.id && !w.closed && !w.single && w.folder===folder)
        matches.push({id,owner,order:w.openOrder ?? 0})
    }
  }
  return new Map(matches.sort((a,b)=>b.order-a.order).map(({id,owner})=>[id,owner]))
}

async function launchFolder(app,folder,docId,selected,owner,kind,order,target) {
  const validate=()=>{
    if (order!==app.openOrder || target()!==folder) throw stale()
  }
  validate()
  if (selected?.archived) return {docId,url:'codex://threads/'+selected.id}
  // Resolve ambiguous projects before registering any task for this directory.
  const project=kind ? await app.projectForFolder(folder,docId) : undefined
  validate()
  const task=owner ? app.library.record(owner) :
    app.library.independentWorkspace({folder,activeId:null,members:[],selection:randomUUID()})
  const v=app.view(task,undefined,undefined,selected?.id)
  await app.connect(v,kind ? 'new' : 'resume',{chosen:selected?.id,kind,project,
    fileLaunch:{docId,validate}})
  validate()
  if (!app.link(v) || selected && task.data.current!==selected.id)
    throw new Failure(v.session.message || '暂时无法打开 Codex，请稍后再试。',503)
  const {workspace}=v
  if (workspace.folder!==folder || !workspace.bound) throw stale()
  // Preserve membership and pending reviews, but never reopen the last article.
  const binding={...workspace.owner.workspace,activeId:null,selection:randomUUID(),directoryView:true}
  delete binding.display
  const next=new Workspace(app.library,workspace.owner,undefined,binding)
  app.library.select(workspace.owner,binding)
  v.workspace=next
  return {...app.present(v,false,order),docId,fileTarget:selected}
}

const date=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
async function fileSession(app,{operation,folder,docId,choice,hasFileSessions=false},target) {
  const {library}=app, doc=library.opened.get(docId)
  const file=target()
  if (!folder && (!doc || doc.path!==file)) throw stale()
  const bindings=()=>folder ? folderBindings(library,file) : fileBindings(library,doc)
  const owners=bindings()
  const preview=operation==='preview'
  const lookup=operation==='sessions' || preview
  const automatic=preview || (operation==='launch' && choice==='recent')
  const kind=choice==='new-ordinary' ? 'ordinary' : choice==='new' ? 'readonly' : undefined
  if (kind && !lookup) {
    // A first-chat menu must not silently become an add-chat menu (or vice versa).
    if (hasFileSessions!==(owners.size>0) || !folder && app.fileSelection && app.fileSelection.doc!==doc) throw stale()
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
  const closed=!folder && (labels.get(sessions[0]?.id)?.archived ?? sessions[0]?.archived)
  const preferred=!folder && automatic && !closed ? await currentFileSession(app,sessions,labels) : undefined
  if ((folder ? file : doc.path)!==target() || (operation!=='sessions' && (order!==app.openOrder || selection!==app.fileSelection))) throw stale()
  const latest=[...bindings()]
  if (latest.length!==owners.size || latest.some(([id,owner],i)=>
    id!==sessions[i].id || owners.get(id).id!==owner.id || sessions[i].archived!==previous[i])) throw stale()
  const choices=sessions.map(s=>{
    const label=labels.get(s.id)
    return {id:s.id,kind:sessionKind(s),title:label?.title || '会话 · '+date.format(s.createdAt)+' · '+s.id.slice(-4),
      project:label?.project===null ? '未加入工程' : label?.project,archived:label?.archived ?? s.archived}
  })
  const rank=s=>s.archived===false ? 0 : s.archived===true ? 2 : 1
  choices.sort((a,b)=>folder ? Number(a.archived===true)-Number(b.archived===true) : rank(a)-rank(b))
  if (operation==='sessions') return {docId,fileSessions:choices}

  const selected=automatic ? (closed ? undefined :
    choices.find(s=>s.id===preferred && s.archived===false) ?? choices.find(s=>s.archived!==true))
    : choices.find(s=>s.id===choice)
  // Preview the same decision without activating, publishing, or creating a chat.
  if (preview) return {docId,hasFileSessions:choices.length>0,fileTarget:selected}
  if (automatic && !selected) throw new Failure('会话已归档，请手动选择历史会话或新建会话。',409)
  if (folder) return launchFolder(app,file,docId,selected,owners.get(selected?.id),kind,order,target)
  if (selected?.archived) {
    // Viewing an archive must not resume it or replace the current binding.
    const url=app.origin+'/d/'+app.addresses.keyFor('file:'+docId)+'/'
    return {docId,url:codexLink(selected.id,url)}
  }
  const current=library.open({docId})
  const {task,threadId:source}=selected
    ? {task:library.record(owners.get(selected.id)),threadId:selected.id} : app.taskFor(current)
  const fileLaunch={docId,validate() {
    if (order!==app.openOrder || selection!==app.fileSelection || doc.path!==target()) throw stale()
  }}
  const v=await app.openSelection(current,task,{id:source,archived:selected?.archived,
    startNew:!!kind && hasFileSessions,fileLaunch,kind})
  if (v.doc.id!==docId || order!==app.openOrder || selection!==app.fileSelection || doc.path!==file) throw stale()
  if (!app.link(v)) throw new Failure(v.session.message || '暂时无法打开 Codex，请稍后再试。',503)
  // A file browsed before restart may differ from the task's active
  // document. Its explicit launch can now establish the Files selection.
  const threadId=v.task.data.current
  if (!selection) app.fileSelection={doc:current,owner:task.id,threadId}
  else if (selection.doc===current) Object.assign(selection,{owner:task.id,threadId})
  // The editor may have saved a sibling since this task last appeared in Codex.
  v.workspace.mirror()
  return {...app.present(v,false,order),fileTarget:selected}
}

// The native catalog uses each project's default root only. Extra roots
// used to resolve conversation ownership must not expand the file catalog.
async function scanFiles(app,ignored) {
  const {library}=app, area=new FileArea(library)
  try {
    const projects=await app.projects()
    app.fileRoots=new Set(projects.map(p=>p.path).filter(p=>library.validProjectPath(p)))
  } catch {
    // A disconnected Codex must not prevent browsing local files.
    app.fileRoots ??= new Set(library.projectPath ? [library.projectPath] : [])
  }
  const grants=new Map()
  const defaults=app.fileRoots, roots=new Set(), files=new Map(), directories=new Map()
  const {index,catalog}=library, known=catalogRoots(library)
  const hidden=new Set(catalog.folders.filter(row=>row.hidden).map(row=>row.path))
  // A name rule on a visible ancestor must also stop an independently
  // listed project before it gets scanned. Keep these roots display-only.
  for (const folder of known.keys()) {
    const {root,branch}=localLocation(folder,defaults,known)
    if (root || branch) ignored.localRoots.add(root ?? branch)
  }
  // Project roots authorize Markdown discovery. Outside projects, a chosen
  // directory lists its own files only. Walking its permitted subdirectories
  // for empty folders never admits an unselected neighbouring document.
  async function walk(starts,project) {
    const pending=starts.filter(folder=>!ignored.hidden(folder)).map(folder=>({folder,showEmpty:true}))
    while (pending.length) {
      await Promise.all(pending.splice(-8).map(async ({folder,showEmpty})=>{
        let entries
        try {
          area.checkedFolder(folder)
          entries=await fs.promises.readdir(folder,{withFileTypes:true})
          area.checkedFolder(folder)
          if (showEmpty && !library.isDraftRoot(folder)) {
            grants.set(folder,directoryKey(folder))
          }
        } catch { return }
        if (defaults.has(folder)) roots.add(folder)
        const names=new Set(), selected=known.get(folder)?.bound
        for (const entry of entries) {
          const {name}=entry
          if (entry.isDirectory() && name!=='.git') {
            const dir=path.join(folder,name)
            if (defaults.has(dir) || ignored.folder(dir,name)) continue
            // A project still includes Markdown in dependencies and assets,
            // without filling the tree with their empty implementation folders.
            const visible=showEmpty && documentFolderName(name)
            if (project || visible && !hidden.has(dir) && !known.get(dir)?.bound) {
              pending.push({folder:dir,showEmpty:visible})
            }
          } else if (entry.isFile() && (project ? /\.(md|markdown)$/i.test(name) : selected && validName(name))) {
            const file=path.join(folder,name)
            if (!ignored.file(file,name) && regular(file)) names.add(name)
          }
        }
        if (selected || names.size || showEmpty && entries.every(entry=>entry.name==='.DS_Store')) {
          directories.set(folder,names)
        }
        if (project && names.size) files.set(folder,names)
      }))
    }
  }
  await walk([...defaults],true)
  const local=[]
  for (const [folder,group] of known) if (group.bound && !directories.has(folder)) local.push(folder)
  await walk(local,false)
  return {roots,files,known,directories,index,catalog,grants}
}

// Project roots stay independent, even inside another project or folder.
// For other known files use the outer grant, or group loose paths within
// one location (e.g. Desktop, Documents or a mounted volume).
const locations=new Set([homedir(),'/Volumes','/Users','/private','/'])
function localLocation(folder,projects,known) {
  let root,branch
  for (let dir=folder;;dir=path.dirname(dir)) {
    if (projects.has(dir)) return {}
    if (known.get(dir)?.bound) root=dir
    if (!branch && locations.has(path.dirname(dir))) branch=dir
    if (dir===path.dirname(dir)) break
  }
  return {root,branch}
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
  return folders.sort((a,b)=>Number(roots.has(b.path))-Number(roots.has(a.path)) || byName(a,b))
}

export async function allFiles(app,docId) {
  const revision=app.visibilityRevision, ignored=fileVisibility(app)
  const {roots,files,known,directories,index,catalog:grants,grants:scanned}=await scanFiles(app,ignored)
  // The native window coalesces refreshes. Do not publish a scan that was
  // already in progress when an ignore, restore or file operation completed.
  const {library}=app
  if (revision!==app.visibilityRevision || index!==library.index || grants!==library.catalog) return allFiles(app,docId)
  const rows=new Map(), selected=new Map(), loose=new Map()
  for (const folder of new Set([...known.keys(),...directories.keys()])) {
    if (ignored.hidden(folder)) continue
    const {bound=false,removable=false,names}=known.get(folder) ?? {}
    const documents=new Set(directories.get(folder))
    for (const name of names ?? []) {
      const file=path.join(folder,name)
      if (!documents.has(name) && !ignored.file(file,name) && regular(file)) documents.add(name)
    }
    if (!directories.has(folder) && !documents.size) continue
    const {root,branch}=localLocation(folder,roots,known)
    if (root) selected.set(root,branch)
    else if (branch) loose.set(branch,commonParent(loose.get(branch),folder))
    rows.set(folder,{path:folder,name:path.basename(folder),
      bound,manageable:canRenameFolder({library,folder,bound}),removable,documents:[...documents].sort(order.compare)})
  }
  // An independently opened file may show a real parent above a selected
  // directory. Keep that directory in place, except for private drafts.
  const local=new Set(loose.values())
  for (const [folder,branch] of selected) {
    const parent=loose.get(branch)
    if (!parent || !folder.startsWith(parent+path.sep) || library.isDraftTask(folder)) local.add(folder)
  }
  const folders=directoryTree(roots,local,rows)
  for (const row of folders) {
    if (!row.inProject) row.parent=folderParent(row.path,app.recentRoots,library)
  }
  const available=new Map()
  function authorize(row) {
    const grant=scanned.get(row.path)
    if (grant) {
      row.folderKey=grant
      available.set(row.path,grant)
    }
    row.directories.forEach(authorize)
  }
  folders.forEach(authorize)
  app.directoryGrants=available
  app.catalogFiles=files
  app.fileTree=folders
  app.ignoredPaths=ignored.entries
  // The editor follows a rename or move by ID, never by a reused filename.
  const current=docId && library.index.find(item=>item.id===docId)
  const catalog={folders,ignoredPaths:ignored.entries}
  return docId ? {...catalog,docId,path:current?.path,
    hasFileSessions:!!current?.path && fileBindings(library,current).size>0} : catalog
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
  if (folder && ['createFolder','createDocument','sessions','preview','launch'].includes(operation)) {
    const area=new FileArea(library,dir,true)
    const target=()=>{
      const grant=app.directoryGrants?.get(dir)
      if (!grant || grant!==selection.docId || fileVisibility(app).hidden(dir)) throw stale()
      if (directoryKey(area.checkedFolder(dir))!==grant) throw stale()
      return dir
    }
    target()
    if (operation==='createFolder' || operation==='createDocument') {
      const ignored=fileVisibility(app)
      const child=typeof name==='string' && name.trim()
      const directory=operation==='createFolder'
      if (!child || !(directory ? documentFolderName(child) : validName(child)) || Buffer.byteLength(child)>255)
        throw new Failure('请使用有效的'+(directory ? '文件夹名称。' : ' Markdown 文档名。'))
      const dest=path.join(dir,child)
      if (directory ? ignored.folder(dest,child) : ignored.file(dest,child))
        throw new Failure('该名称已忽略，请换个名称或先恢复显示。')
      if (directory) {
        try { fs.mkdirSync(dest) } catch (error) {
          if (error.code==='EEXIST') throw new Failure('该名称已存在，请换个名称。',409)
          throw error
        }
      } else area.openDocument(dir,child,true)
      app.visibilityRevision=(app.visibilityRevision ?? 0)+1
      return {path:dest}
    }
    return fileSession(app,selection,target)
  }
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
  const lookup=()=>catalogRoots(library).get(dir) ??
    (!folder && app.catalogFiles?.get(dir)?.has(path.basename(file)) ? {bound:false} : undefined)
  const group=lookup()
  if (!group) throw stale()
  const workspace=new FileArea(library,dir,group.bound)
  const target=()=>{
    const latest=lookup()
    if (!latest || latest.bound!==group.bound || latest.removable!==group.removable) throw stale()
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
  if (operation==='remove' && folder && group.removable) {
    workspace.checkedFolder(dir)
    // The native action also hides this path from Recents. A standalone
    // catalog root may outlive its last entry there.
    const recent=taskFolders(library).find(entry=>entry.folder===dir && entry.taskRemovedAt<entry.order)
    if (recent) hideFolder(library,recent,true)
    else library.hideCatalogFolder(dir)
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
  const folder=path.dirname(doc.path), records=library.fileIndex
  workspace.folder=folder
  workspace.bound=library.isDraftTask(folder) || records.some(item=>
    item.workspace?.folder===folder && !item.workspace.single && !item.workspace.closed)
  // A catalog path alone cannot authorize a parent. Only the selected,
  // registered member can use the same task as review. Ambiguous roots
  // stay file-only. Keep this FileArea stable for preview IDs.
  if (!workspace.bound && app.fileSelection?.doc===doc) {
    const root=reviewContext(app,view)?.workspace.folder
    if (root && !records.some(({workspace:w})=>w && !w.single && !w.closed && w.folder!==root &&
        w.members.includes(id) && containsDirectory(w.folder,folder))) {
      workspace.folder=root
      workspace.bound=true
    }
  }
  return view
}
