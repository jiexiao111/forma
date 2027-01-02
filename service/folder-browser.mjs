import {randomUUID} from 'node:crypto'
import {dirname,isAbsolute} from 'node:path'
import {Failure} from './failure.mjs'
import {Workspace} from './workspace.mjs'
import {containsDirectory} from './task-directories.mjs'
import {pageBinding} from './addresses.mjs'
import {linkFolder} from './recent-folders.mjs'

const stale=()=>new Failure('任务已变化，请重新选择文件夹或会话。',409)

// Only a session-specific address can grant access. A shared/legacy URL
// must not infer an author from the most recently active conversation.
function pinnedThread(app,view,key) {
  const {pinned,threadId}=pageBinding(app,view,key)
  const {task}=view
  const session=task.data.sessions.find(s=>s.id===threadId)
  if (session?.archived) throw new Failure('当前会话已归档，请先取消归档。',409)
  if (!pinned) return
  if (!session || app.library.workbench(threadId)?.recordId!==task.id) throw stale()
  return threadId
}

// Changing the root replaces only this workbench's access grant. Keep
// historical scope IDs and members for reviews without moving credentials,
// assigning a different sidebar URL or inheriting a sibling's selection.
function selectFolder(app,source,key,threadId,folder,display) {
  if (source.connecting || source.checking.has(threadId)) throw stale()
  const {workspace}=source, {owner}=workspace
  const previous=owner.workspace
  const history=previous?.history ?? []
  const saved=history.find(item=>item.folder===folder)
  const remaining=history.filter(item=>item.folder!==folder)
  if (workspace.bound && !previous?.closed) {
    const {history,display,...entry}=previous
    remaining.push({...entry,activeId:null})
  }
  const binding={...saved,folder,activeId:null,members:saved?.members ?? [],display,
    history:remaining,selection:randomUUID(),openOrder:app.openOrder,
    scopeOwner:saved ? saved.scopeOwner ?? owner.id : app.library.workbench(threadId).id}
  const shown=display && app.library.index.find(item=>item.id===display.document)
  if (shown?.path && containsDirectory(folder,dirname(shown.path))) {
    binding.activeId=shown.id
    binding.members=[...new Set([...binding.members,shown.id])]
    delete binding.display
  }
  const next=new Workspace(app.library,owner,undefined,binding)
  try { app.library.select(owner,binding) }
  catch (error) { workspace.mirror(); throw error }
  source.workspace=next
  source.browsers.delete(key)
  source.seenPages.delete(threadId)
  delete source.bindingChoices
  delete source.showDocument
}

// A sidebar URL belongs to a conversation, not to the folders it browses.
// Never publish a browsing selection to either conversation's working copy.
class BrowserWorkspace extends Workspace {
  constructor(library,folder) {
    super(library,{id:randomUUID(),workspace:{folder,activeId:null,members:[]}})
  }
  mirror() {}
  select(name,create,directoryKey) {
    if (create && typeof name==='string') {
      name=name.trim()
      if (!name) throw new Failure('请输入文档名称。')
      if (!/\.(md|markdown)$/i.test(name)) name+='.md'
    }
    const folder=this.resolveDirectory(directoryKey)
    return this.activate(this.openDocument(folder,name,create))
  }
  activate(doc) {
    this.documentDirectory(doc)
    this.doc=doc
    return doc
  }
}

export function browseFolder(app,view,key,folder) {
  if (typeof folder!=='string' || !isAbsolute(folder)) throw stale()
  let source=view.source ?? view
  source.workspace.checkedFolder(folder)
  const current=view.listing ?? view.workspace
  if (current.bound && current.folder===folder) return view
  app.openOrder++
  const threadId=pinnedThread(app,source,key)
  if (threadId) {
    if (app.library.isDraftRoot(folder)) throw new Failure('请在草稿箱中选择单个任务文件夹。',403)
    const display=view.doc.empty ? undefined : view.selectedRoot ? source.workspace.owner.workspace.display :
      {threadId,folder:view.workspace.folder,bound:view.workspace.bound,document:view.doc.id}
    selectFolder(app,source,key,threadId,folder,display)
    return sidebarView(app,source,key)
  }
  const listing=new BrowserWorkspace(app.library,folder)
  const browser=withListing(source,key,listing,view.doc.empty ? listing : view.workspace)
  browser.sessionFolder=folderSessions(app,folder).size ? folder : view.sessionFolder
  return browser
}

function withListing(source,key,listing,editor) {
  const browser=Object.create(source,{
    source:{value:source}, listing:{value:listing},
    workspace:{value:editor,writable:true},
    doc:{get(){return this.workspace.doc}}
  })
  source.browsers.set(key,browser)
  return browser
}

// The pinned URL identifies the sidebar. Its displayed document may still
// belong to a previous task, independently of the folder used by the Skill.
// Only restore an existing member by ID; never infer access from a filename.
export function sidebarView(app,source,key) {
  const browser=source.browsers.get(key)
  const display=source.workspace.owner.workspace?.display
  if (browser && !browser.selectedRoot) return browser
  if (!display || display.threadId!==app.addresses.threads.get(key) || !source.doc.empty) {
    if (browser) source.browsers.delete(key)
    return source
  }
  const file=app.library.index.find(item=>item.id===display.document)
  const {folder,bound}=display
  const valid=file?.path && folder &&
    (bound ? containsDirectory(folder,dirname(file.path)) : folder===dirname(file.path))
  if (valid && browser?.doc.id===file.id && browser.workspace.folder===folder &&
      browser.workspace.bound===bound && browser.listing===source.workspace) return browser
  source.browsers.delete(key)
  if (!valid) return source
  try {
    const editor=new BrowserWorkspace(app.library,folder)
    editor.bound=bound
    editor.activate(app.library.open({docId:file.id,background:true}))
    const view=withListing(source,key,source.workspace,editor)
    view.selectedRoot=true
    view.sessionFolder=source.workspace.folder
    return view
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    return source
  }
}

export function chooseFolder(app,view,key) {
  const token=randomUUID()
  const threadId=pinnedThread(app,view,key)
  const readonly=app.library.workbench(threadId)?.kind==='readonly'
  app.folderPicker={token,view,key,doc:view.doc,threadId}
  app.notify?.({event:'chooseFolder',docId:token,path:view.listing?.folder ?? (view.workspace.bound ? view.workspace.folder : undefined),
    message:threadId ? (readonly ? '当前 Codex 会话将通过 Forma 只读访问所选文件夹，原工程不变。' :
      '当前 Codex 会话将通过 Forma 读写所选任务文件夹，原工程不变。') : undefined})
}

export function pickedFolder(app,cmd) {
  const picker=app.folderPicker
  if (!picker || cmd.docId!==picker.token) throw stale()
  app.folderPicker=null
  const {view,key,doc}=picker
  if (app.resolveView(key)!==view || view.doc!==doc || pinnedThread(app,view,key)!==picker.threadId) throw stale()
  browseFolder(app,view,key,cmd.path)
}

function folderSessions(app,folder) {
  const result=new Map()
  if (!folder) return result
  for (const {workspace:w,recordId,threadId} of app.library.boards.values()) {
    if (w.folder!==folder || w.single || w.closed) continue
    const task=app.library.record(app.library.index.find(item=>item.id===recordId))
    const session=task.data.sessions.find(s=>s.id===threadId)
    if (session) result.set(threadId,{task,session})
  }
  return result
}

export function listingId(view) {
  return view.source && !view.selectedRoot ? view.listing.owner.id : (view.listing ?? view.workspace).owner?.workspace?.selection
}

export function sessionFolder(view,page) {
  if (view.source) return view.sessionFolder
  if (page?.pinned && view.workspace.bound && view.workspace.owner.workspace?.selection) return view.workspace.folder
}

export function browserSessions(app,view,page) {
  const sessions=folderSessions(app,sessionFolder(view,page))
  for (const session of view.task.data.sessions) sessions.set(session.id,{task:view.task,session})
  return sessions
}

export async function browserAction(app,view,key,op,body) {
  const {source=view,listing=view.workspace,doc}=view
  const page=pageBinding(app,view,key)
  const current=()=>(source.browsers.get(key) ?? source)===view && app.addresses.owners.get(key)===source.task.id
  if (body.documentId!==doc.id || body.currentId!==page.threadId || !current()) throw stale()
  if (op==='returnfolder' && !view.selectedRoot) {
    app.openOrder++
    source.browsers.delete(key)
    return app.state(source,page)
  }
  if (op==='linkfolder') {
    if (!page.threadId || page.needsSelection || page.threadId!==source.task.data.current || source.connecting ||
        folderSessions(app,listing.folder).size) throw stale()
    await linkFolder(app,source,listing.checkedFolder(listing.folder))
    if (source.workspace.folder===listing.folder) source.browsers.delete(key)
    return {ok:true}
  }
  if (op!=='session' || body.action!=='restore' || !body.threadId || page.threadId===body.threadId) throw stale()
  const target=browserSessions(app,view,page).get(body.threadId)
  if (!target) throw stale()
  const {task}=target
  const sameFolder=view.source && view.workspace===listing && task.workspace?.folder===listing.folder
  if (task!==source.task) listing.checkedFolder(sessionFolder(view,page))
  const order=++app.openOrder
  const destination=app.view(task)
  await app.connect(destination,'restore',{chosen:body.threadId})
  if (order!==app.openOrder || !current() || view.doc!==doc ||
      task.data.current!==body.threadId || browserSessions(app,view,page).get(body.threadId)?.task!==task) throw stale()
  if (sameFolder && !doc.empty) app.selectDocument(doc,task)
  const launch=app.present(destination,false,order)
  source.browsers.delete(key)
  if (app.notify) app.notify({event:'openWorkbench',...launch})
  return {session:app.sessionState(view,page),browserUrl:launch.browserUrl,openUrl:app.notify ? undefined : launch.url}
}
