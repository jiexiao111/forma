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
function ordinaryPage(app,view,key) {
  const {pinned,threadId}=pageBinding(app,view,key)
  const {task}=view
  const session=task.data.sessions.find(s=>s.id===threadId)
  if (session?.archived) throw new Failure('当前会话已归档，请先取消归档。',409)
  if (!pinned || session?.kind!=='ordinary') return
  if (app.library.ordinaryOwner(threadId)?.id!==task.id) throw stale()
  return threadId
}

// The first choice fills the empty owner created by startConversation.
// Later choices leave the previous folder (and any sibling sessions) intact.
function selectTask(app,source,key,threadId,folder,{display,selected,staged}={}) {
  const {task,workspace}=source
  if (source.connecting || source.checking.has(threadId)) throw stale()
  const binding={folder,activeId:null,members:[],display,selection:randomUUID(),openOrder:app.openOrder}
  if (selected) {
    binding.scopeOwner=task.workspace?.scopeOwner ?? task.id
    binding.activeId=selected.id
    binding.members=[...new Set([...(task.workspace?.members ?? []),selected.id])]
  }
  if (workspace.unbound && task.data.sessions.length===1) {
    const next=new Workspace(app.library,task,undefined,binding)
    try { app.library.select(task,binding) }
    catch (error) { workspace.mirror(); throw error }
    source.workspace=next
    source.browsers.delete(key)
    delete source.bindingChoices
    return source
  }
  let destination
  app.library.switchOrdinaryFolder(task,threadId,binding,(target,commit)=>{
    const existing=app.views.get(target.id)
    if (existing?.connecting) throw stale()
    const shown=display && app.library.index.find(item=>item.id===display.document)
    if (shown?.path && containsDirectory(folder,dirname(shown.path))) {
      binding.activeId=shown.id
      if (!binding.members.includes(shown.id)) binding.members=[...binding.members,shown.id]
      delete binding.display
    }
    const next=new Workspace(app.library,target,selected,binding)
    try {
      destination=app.view(target,undefined,next)
      app.addresses.movePage(key,target.id,commit)
    } catch (error) {
      if (existing) existing.workspace.mirror()
      else {
        app.views.delete(target.id)
        if (!app.library.index.some(item=>item.id===target.id)) app.addresses.retire(new Set(),new Set([target.id]))
      }
      throw error
    }
    destination.workspace=next
  },staged)
  if (source.connections.has(threadId)) destination.connections.set(threadId,source.connections.get(threadId))
  source.connections.delete(threadId)
  source.seenPages.delete(threadId)
  source.browsers.delete(key)
  delete source.bindingChoices
  if (source.showDocument?.threadId===threadId) delete source.showDocument
  if (app.current===source) app.current=destination
  return destination
}

// Older libraries and an explicit "new chat" may share one task record.
// Split on the first independent choice, after the new file has validated.
export function independentChoice(app,view,key) {
  if (!key || view.source || !view.workspace.bound || view.task.data.sessions.length<2 ||
      app.library.isDraftRoot(view.workspace.folder)) return
  const threadId=ordinaryPage(app,view,key)
  if (!threadId) return
  return (selected,staged)=>selectTask(app,view,key,threadId,view.workspace.folder,{selected,staged})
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
  const threadId=ordinaryPage(app,source,key)
  if (threadId) {
    if (app.library.isDraftRoot(folder)) throw new Failure('请在草稿箱中选择单个任务文件夹。',403)
    const display=view.doc.empty ? undefined : view.selectedRoot ? source.task.workspace.display :
      {threadId,task:source.task.id,document:view.doc.id}
    source=selectTask(app,source,key,threadId,folder,{display})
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
  const display=source.task.workspace?.display
  if (browser && !browser.selectedRoot) return browser
  if (!display || display.threadId!==app.addresses.threads.get(key) || !source.doc.empty) {
    if (browser) source.browsers.delete(key)
    return source
  }
  const original=app.library.index.find(item=>item.id===display.task)
  const file=app.library.index.find(item=>item.id===display.document)
  const w=original?.workspace
  const valid=file?.path && original && !w?.closed && (w ? w.members.includes(file.id) &&
    containsDirectory(w.folder,dirname(file.path)) : file===original)
  if (valid && browser?.doc.id===file.id && browser.workspace.folder===(w?.folder ?? dirname(file.path)) &&
      browser.workspace.bound===(!!w && !w.single) && browser.listing===source.workspace) return browser
  source.browsers.delete(key)
  if (!valid) return source
  try {
    const editor=new BrowserWorkspace(app.library,w?.folder ?? dirname(file.path))
    editor.bound=!!w && !w.single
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
  const threadId=ordinaryPage(app,view,key)
  app.folderPicker={token,view,key,doc:view.doc,threadId}
  app.notify?.({event:'chooseFolder',docId:token,path:view.listing?.folder ?? (view.workspace.bound ? view.workspace.folder : undefined),
    message:threadId ? '当前 Codex 会话将通过 Forma 读写所选任务文件夹，原工程不变。' : undefined})
}

export function pickedFolder(app,cmd) {
  const picker=app.folderPicker
  if (!picker || cmd.docId!==picker.token) throw stale()
  app.folderPicker=null
  const {view,key,doc}=picker
  if (app.resolveView(key)!==view || view.doc!==doc || ordinaryPage(app,view,key)!==picker.threadId) throw stale()
  browseFolder(app,view,key,cmd.path)
}

function folderSessions(app,folder) {
  const result=new Map()
  if (!folder) return result
  for (const item of app.library.index) {
    const w=item.workspace
    if (!w || w.folder!==folder || w.single || w.closed || !app.library.sessionOrder(item).length) continue
    const task=app.library.record(item)
    for (const session of task.data.sessions) result.set(session.id,{task,session})
  }
  return result
}

export function listingId(view) {
  return view.source && !view.selectedRoot ? view.listing.owner.id : view.task?.workspace?.selection
}

export function sessionFolder(view,page) {
  if (view.source) return view.sessionFolder
  if (page?.pinned && view.workspace.bound && view.task.workspace?.selection &&
      view.task.data.sessions.some(s=>s.id===page.threadId && s.kind==='ordinary')) return view.workspace.folder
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
