import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {Failure} from './failure.mjs'
import {Workspace} from './workspace.mjs'
import {pageBinding} from './session-pages.mjs'
import {linkFolder} from './recent-folders.mjs'

const stale=()=>new Failure('任务已变化，请重新选择文件夹或会话。',409)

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
  const source=view.source ?? view
  source.workspace.checkedFolder(folder)
  const current=view.listing ?? view.workspace
  if (current.bound && current.folder===folder) return view
  app.openOrder++
  const listing=new BrowserWorkspace(app.library,folder)
  // An open editor still owns its document, material scope and saves until
  // a file is picked. Only the navigation controls use the new directory.
  const browser=Object.create(source,{
    source:{value:source}, listing:{value:listing},
    workspace:{value:view.doc.empty ? listing : view.workspace,writable:true},
    doc:{get(){return this.workspace.doc}}
  })
  // Keep the last linked folder available for a deliberate choice even
  // when the next selection is an unrelated, offline folder.
  browser.sessionFolder=folderSessions(app,folder).size ? folder : view.sessionFolder
  source.browsers.set(key,browser)
  return browser
}

export function chooseFolder(app,view,key) {
  const token=randomUUID()
  app.folderPicker={token,view,key,doc:view.doc}
  app.notify?.({event:'chooseFolder',docId:token,path:view.listing?.folder ?? (view.workspace.bound ? view.workspace.folder : undefined)})
}

export function pickedFolder(app,cmd) {
  const picker=app.folderPicker
  if (!picker || cmd.docId!==picker.token) throw stale()
  app.folderPicker=null
  const {view,key,doc}=picker
  if (app.resolveView(key)!==view || view.doc!==doc) throw stale()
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

export function browserSessions(app,view) {
  const sessions=folderSessions(app,view.sessionFolder)
  for (const session of view.task.data.sessions) sessions.set(session.id,{task:view.task,session})
  return sessions
}

export async function browserAction(app,view,key,op,body) {
  const {source,listing,doc}=view
  const page=pageBinding(app,view,key)
  if (body.documentId!==doc.id || body.currentId!==page.threadId || source.browsers.get(key)!==view) throw stale()
  if (op==='returnfolder') {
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
  const target=browserSessions(app,view).get(body.threadId)
  if (!target) throw stale()
  const {task}=target
  const sameFolder=view.workspace===listing && task.workspace?.folder===listing.folder
  if (task!==source.task) listing.checkedFolder(view.sessionFolder)
  const order=++app.openOrder
  const destination=app.view(task)
  await app.connect(destination,'restore',{chosen:body.threadId})
  if (order!==app.openOrder || source.browsers.get(key)!==view || view.doc!==doc ||
      task.data.current!==body.threadId || browserSessions(app,view).get(body.threadId)?.task!==task) throw stale()
  if (sameFolder && !doc.empty) app.selectDocument(doc,task)
  const launch=app.present(destination,false,order)
  source.browsers.delete(key)
  if (app.notify) app.notify({event:'openWorkbench',...launch})
  return {session:app.sessionState(view,page),browserUrl:launch.browserUrl,openUrl:app.notify ? undefined : launch.url}
}
