import { WorkbenchAddresses, codexLink, pageBinding } from './addresses.mjs'
import { readPage, requestFromPage, restoreFailure } from './session-pages.mjs'
import { allFiles, fileBindings, fileConnection, localFileView, manageFile, restoreFileTask } from './all-files.mjs'
import { fileVisibility } from './file-visibility.mjs'
import { Library, Failure, isOrdinary, sessionKind } from './library.mjs'
import { savePageProject, activate, bindOptions, bindSession, isArchived, markConnected, setSessionArchived, unbindSession, verifyHistory, verifyOrdinary } from './session-binding.mjs'
import { projectInstructions } from './review.mjs'
import {collectReadonly} from './readonly-delivery.mjs'
import { checkDirectory } from './desktop-move.mjs'
import {regenerate} from './regenerate.mjs'
import { reviewContext, taskReview, taskPendingCount, openReviewDocument } from './task-review.mjs'
import {browseFolder, chooseFolder, pickedFolder, browserSessions, browserAction, sidebarView, listingId, sessionFolder} from './folder-browser.mjs'
import { Workspace } from './workspace.mjs'
import { missingDocument, openingDocument } from './open-document.mjs'
import { finishCleanup, sweepWorktrees } from './worktree-cleanup.mjs'
import { containsDirectory } from './task-directories.mjs'
import { agentMaterial, imageName, imageReferences, invalidateMaterials, readTaskMaterial, materialDirectory, materialScope } from './materials.mjs'
import { agentScope, listAgentDocuments, readNamedDocuments, submitDocuments } from './agent-documents.mjs'
import { publishIndex } from './index-review.mjs'
import { managedReferences } from './material-reader.mjs'
import { canRenameFolder } from './rename.mjs'
import { requestRelocation, resolveRelocation } from './move.mjs'
import { folderParent, listFolders, openFolder, recentDirectory, removeFromList, resolveFolder, folderChoice } from './recent-folders.mjs'
import { askTrash, moveToTrash, resolveTrash } from './trash.mjs'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { indexProjectRoots, matchProject, ProjectCancelled } from './project-choice.mjs'

const label = new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const sessionTitle = s => '会话 · '+label.format(s.createdAt)+' · '+s.id.slice(-4)
const ordinaryInstructions = '处理当前会话关联的 Forma 文档或素材时，使用 Forma 技能的普通会话流程。通过本机服务读取当前任务、提交正文修改建议，等用户在工作台审阅。不要直接改写原稿、代替用户接受建议或自行搜索其他文件。关联无法确认时请用户核对。'

function unavailable(error) {
  const status = error.code === 'DELETED' ? 'deleted' : 'offline'
  const message = status === 'deleted' ? '原会话已删除，你可以新建会话。'
    : /[\u4e00-\u9fa5]/.test(error.message) ? error.message : 'Codex 暂时不可用，可以继续独立编辑。'
  return {status,message,busy:false}
}

export class Workbench {
  constructor({home,bridge,notify,onVisible,detectSession,chooseProject,timeout=10000,trash=moveToTrash}) {
    this.library = new Library(home)
    this.trash=trash
    // Reserve an order before awaiting Codex. A slow earlier request must
    // not supersede a later open, including within the same millisecond.
    this.openOrder=this.library.index.reduce((max,item)=>Math.max(max,item.workspace?.openOrder??0,item.workspace?.recentOrder??0),0)
    this.addresses = new WorkbenchAddresses(this.library)
    try { finishCleanup(this) }
    catch { console.warn('上次工作树清理未完成，将在下个周期重试。') }
    this.bridge = bridge
    this.notify = notify
    this.onVisible = onVisible
    this.detectSession = detectSession
    this.chooseProject = chooseProject
    this.foregroundEpoch = 0
    this.timeout = timeout
    this.generating=new Map()
    this.views = new Map()
    this.access = new Map()
    this.library.onFilesChanged=change=>invalidateMaterials(this,change)
    this.current = null
    this.timer = setInterval(()=>this.poll(),1200)
    this.timer.unref()
    const check=async()=>{
      try { await this.sweepWorktrees() }
      catch { console.warn('无法完成工作树核对，将在下个周期重试。') }
      if (!this.closed) this.cleanupTimer=setTimeout(check,15*60_000).unref()
    }
    this.cleanupTimer=setTimeout(check,10_000).unref()
  }
  sweepWorktrees() {
    if (this.closed) return
    return this.sweeping ??= sweepWorktrees(this).catch(error=>{
      this.missingWorktrees=undefined
      throw error
    }).finally(()=>{ this.sweeping=undefined })
  }
  view(doc,selected,prepared,threadId) {
    const existing=this.views.get(doc.id)
    if (existing) return existing.forThread(threadId)
    const {addresses,origin,library}=this
    const editors=new Map(), pages=new Map()
    const editor=id=>{
      const board=id && library.workbench(id)
      if (id && board?.recordId!==doc.id) throw new Failure('工作台关联已变化。',410)
      const current=editors.get(id)
      if (current && current.boardId===board?.id) return current
      const owner=board ? library.editorOwner(doc,id) : doc
      const initial=selected && (!threadId || threadId===id) ? selected : undefined
      const area=prepared ?? new Workspace(library,owner,initial,board?.workspace ?? doc.workspace)
      area.boardId=board?.id
      editors.set(id,area)
      return area
    }
    const taskKey=addresses.keyFor(doc.id)
    // Views may share credentials and background polling. Each pinned page
    // still owns its editor and its connection to a single conversation.
    const offline={status:'offline',busy:false}
    const view = {task:doc,get doc(){return this.workspace.doc},taskKey,
      get workspace(){return editor(this.boardThread ?? doc.data.current)},
      set workspace(area){
        const id=this.boardThread ?? doc.data.current
        area.boardId=library.workbench(id)?.id
        editors.set(id,area)
      },
      forThread(id) {
        if (!id || id===doc.data.current) return view
        if (!pages.has(id)) pages.set(id,Object.create(view,{boardThread:{value:id},rootView:{value:view},
          sessionOperation:{get:()=>view.sessionOperation,set:value=>{view.sessionOperation=value}}}))
        return pages.get(id)
      },
      editors,
      keyFor(id){return id ? addresses.keyFor(doc.id,id) : taskKey},
      urlFor(id){return origin+'/d/'+this.keyFor(id)+'/'},
      get key(){return this.keyFor(doc.data.current)},
      get url(){return this.urlFor(doc.data.current)},
      browsers:new Map(),connections:new Map(),checking:new Map(),seenPages:new Map(),watching:new Map(),reading:new Set(),lastVisible:0,
      // A pending switch belongs to the task. Never replace the previous
      // chat's live status with a snapshot when a switch fails or is cancelled.
      get connecting(){return !!this.sessionOperation},
      connectionFor(id){
        if (id===doc.data.current && this.sessionOperation==='connect') return {status:'connecting',busy:false}
        if (!id && doc.data.current) return offline
        return this.connections.get(id) ?? offline
      },
      get session(){return this.connectionFor(doc.data.current)},
      set session(status){this.connections.set(doc.data.current,status)}}
    for (const {id,archived} of doc.data.sessions) {
      if (archived) view.connections.set(id,{status:'archived',busy:false})
    }
    const target=view.forThread(threadId)
    editor(threadId ?? doc.data.current)
    selected=prepared=undefined
    this.views.set(doc.id,view)
    return target
  }
  // Restore only the requested task. Never fall back to another task, open
  // a new tab, or start a chat just because a browser has reloaded.
  resolveView(key,filesWindow=false) {
    const id=this.addresses.owners.get(key)
    if (!id) throw new Failure('请从 Forma 菜单重新打开文档。',404)
    if (id.startsWith('file:')) {
      const local=localFileView(this,key,id.slice(5))
      // After a service restart only the actual Files window may restore its
      // selection. A preview link or an old tab polling state must not do so.
      if (filesWindow && !this.fileSelection) restoreFileTask(this,local.doc,true)
      return local
    }
    const thread=this.addresses.threads.get(key)
    if (!this.views.has(id)) this.view(this.library.sessionOwner(id,false,thread),undefined,undefined,thread)
    const view=this.views.get(id)
    if (view.task.id!==id) throw new Failure('无法核对工作台地址。',404)
    const {threadId}=pageBinding(this,view,key)
    if (!view.connecting && threadId && threadId===view.task.data.current &&
        view.session.status==='offline' && !view.session.message) this.resumePage(view,threadId)
    return sidebarView(this,view.forThread(threadId),key)
  }
  resumePage(view,id) {
    const root=view.rootView ?? view
    const pending=this.connect(root,'resume',{page:id})
    root.resuming={id,pending}
    const clear=()=>{ if (root.resuming?.pending===pending) delete root.resuming }
    pending.then(clear,clear)
  }
  async connect(view, action='resume', options={}) {
    if (view.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
    const doc=view.task
    const restoringBinding=options.page && doc.data.sessions.find(s=>s.id===options.page)
    if (options.page && (!restoringBinding || doc.data.detached || doc.data.current!==options.page)) return
    // A refresh stays detached. A later explicit open can reuse a remaining
    // conversation instead of silently abandoning the rest of the history.
    const chosen=options.chosen ?? (action==='resume' && doc.data.detached
      ? doc.data.sessions[0]?.id : undefined)
    const target=doc.data.sessions.find(s=>s.id===(chosen ?? doc.data.current))
    const restoring=action==='restore' || (action==='resume' && !!chosen && chosen!==doc.data.current)
    const selected=restoring && doc.data.sessions.find(s=>s.id===chosen)
    if (restoring && !selected) {
      throw new Failure('只能恢复当前任务曾使用的会话。',403)
    }
    const last = view.session
    const order=this.openOrder
    view.sessionOperation='connect'
    try {
      if (action!=='new' && target) {
        const archived=options.archived ?? (this.bridge.isArchived
          ? await isArchived(this.bridge,target.id,!!target.archived) : !!target.archived)
        if (archived!==!!target.archived) setSessionArchived(this.bridge,view,target,archived)
        if (archived) {
          if (action!=='resume') throw new Failure('会话已归档，请先取消归档。',409)
          return
        }
      }
      if (restoring) {
        const previous=doc.data.current, file=view.doc
        // Never race the same thread's in-flight page verification.
        if (view.checking.has(chosen)) await view.checking.get(chosen)
        const verified=await verifyHistory(this.bridge,doc,selected)
        let activated=false
        try {
          if (order!==this.openOrder) return
          if (doc.data.current!==previous || view.doc!==file) throw new Failure('任务已变化，请重新选择会话。',409)
          const workspace=options.order && view.forThread(chosen).workspace.openRecord(options.order,true)
          this.library.activateSession(doc,verified,workspace)
          activated=true
        } finally {
          if (!activated && selected.kind!=='ordinary' && !view.watching.has(selected.id)) this.bridge.forget?.(selected.id)
        }
        activate(view,selected,verified.desktopReadOnly)
        return
      }
      const id=doc.data.current
      if (action==='new' || !id) {
        const file=view.doc, folder=view.workspace.folder
        const kind=options.kind ?? this.library.defaultSessionMode
        // Folder switches resolve the source project before opening the
        // destination. An explicit undefined means neither project was set.
        const project=Object.hasOwn(options,'project') ? options.project :
          await this.projectForCreation(doc,action,options.openFolder,options.fileLaunch?.docId)
        options.fileLaunch?.validate()
        // A newer choice can still prevent creation up to the outbound
        // request. Once sent, keep the returned binding but skip navigation.
        if (order!==this.openOrder) return
        if (doc.data.current!==id || view.doc!==file || view.workspace.folder!==folder) {
          throw new Failure('任务已变化，请重新选择会话。',409)
        }
        const title='Forma · '+(doc.workspace ? view.workspace.name : view.doc.name)
        if (kind==='ordinary') {
          let cwd=project?.path ?? folder
          if (!project && !view.workspace.bound) {
            // A single opened file does not grant its parent as a workspace.
            cwd=path.join(this.library.home,'Workspaces',doc.id)
            await mkdir(cwd,{recursive:true,mode:0o700})
            options.fileLaunch?.validate()
            if (order!==this.openOrder) return
          }
          this.library.requireCurrentIndex()
          const threadId=await this.bridge.create({kind,cwd,title,project,instructions:ordinaryInstructions})
          if (doc.data.current!==id || view.doc!==file || view.workspace.folder!==folder) {
            throw new Failure('任务已变化，请重新选择会话。',409)
          }
          const session={id:threadId,kind,createdAt:Date.now(),seen:[]}
          this.library.bindSession(doc,session,{workspace:view.workspace.owner.workspace})
          activate(view,session)
          return
        }
        const {cwd,copyId}=doc.prepareReader(view.doc)
        const request={cwd,title,instructions:projectInstructions(cwd)}
        if (project) request.project=project
        this.library.requireCurrentIndex()
        const session={id:await this.bridge.create(request),createdAt:Date.now(),seen:[],...(copyId ? {copyId} : {})}
        if (project) session.project={id:project.id,path:project.path}
        this.library.bindSession(doc,session,{workspace:view.workspace.owner.workspace})
        markConnected(view,session)
        return
      }
      const binding=doc.data.sessions.find(s=>s.id===id)
      if (!binding) throw new Failure('无法核对当前任务的会话关联。')
      if (binding.kind==='ordinary') {
        if (!isOrdinary(doc,id)) throw new Failure('无法核对当前任务的会话关联。')
        await verifyOrdinary(this.bridge,id)
        markConnected(view,binding)
        return
      }
      const watch=view.watching.get(id)
      if (watch && last.status==='connected') {
        // Reopening the same chat must not discard an in-flight read.
        watch.next=0
        watch.until=Date.now()+90000
        return
      }
      const mode=await this.bridge.verify({cwd:doc.directoryFor(binding),threadId:id,current:doc.data.current===id,project:binding.project,
        projectTag:binding.projectTag,desktop:binding.desktop})
      if (mode===false) throw new Failure('无法核对会话的只读权限，请检查 Codex 设置。')
      savePageProject(this.bridge,view,binding,mode?.project)
      markConnected(view,binding,{observing:mode==='observing',desktopReadOnly:mode?.desktopReadOnly})
    } catch(e) {
      if (action==='new' || action==='restore' || target?.archived || e instanceof ProjectCancelled) {
        if (e instanceof Failure) throw e
        if (restoring && e.code==='DELETED') throw new Failure('所选会话已被删除，请选择其他会话。',409)
        if (restoring && e.code==='BUSY') throw new Failure('Codex 正在使用这条会话，暂时无法核对只读权限或文档副本。请稍后重试。',409)
        throw new Failure(unavailable(e).message,503)
      }
      view.session=restoreFailure(unavailable(e),last,restoringBinding,e)
    } finally { view.sessionOperation=undefined }
  }
  // Continue polling the originating conversation after the user has moved on.
  poll() {
    const now=Date.now()
    for (const v of this.views.values()) {
      const session=v.task.data.sessions.find(s=>s.id===v.task.data.current)
      const waiting=session?.desktop?.pending
      if (waiting && !session.archived && !v.connecting) checkDirectory(this,v,session,now)
      for (const [id,watch] of v.watching) {
        if (waiting && id===session.id) continue
        if (v.reading.has(id) || watch.next>now || v.connecting) continue
        const foreground = now-v.seenPages.get(id)<5000 || this.current===v && id===v.task.data.current
        watch.next=now+(foreground||watch.until>now?1100:15000)
        void this.#readReplies(v,id,watch)
      }
    }
  }
  async #readReplies(view,id,watch) {
    // Re-verification replaces the watcher, but the previous request still
    // occupies this chat's slot. Only the verified watcher can collect.
    view.reading.add(id)
    try {
      const {turns,busy,checkedThrough}=await this.bridge.read(id,watch.after)
      if (view.watching.get(id)!==watch) return
      if (turns.length) {
        const page=view.forThread(id)
        view.task.collect(id,turns,key=>page.workspace.byRevision(key),
          turn=>collectReadonly(page,id,turn,watch.observing))
      }
      watch.after=checkedThrough
      if (busy) watch.until=Date.now()+60000
      view.connections.set(id,{status:'connected',busy,message:watch.message,observing:watch.observing})
    } catch (error) {
      if (view.watching.get(id)!==watch) return
      let status=unavailable(error)
      if (error.code==='CWD_CHANGED' || error.code==='DELETED') {
        view.watching.delete(id)
        this.bridge.forget?.(id)
        if (error.code==='CWD_CHANGED') {
          // Only a visible page may reverify its own binding.
          status=restoreFailure(status,null,view.task.data.sessions.find(s=>s.id===id),error)
        }
      } else watch.next=Date.now()+10000
      view.connections.set(id,status)
    } finally { view.reading.delete(id) }
  }
  link(v,id=v.task.data.current) {
    if (!id || v.connectionFor(id).status!=='connected') return undefined
    return codexLink(id,v.urlFor(id))
  }
  sessionState(v,page) {
    const {task:d}=v
    const currentId=page ? page.threadId : d.data.current
    const binding=d.data.sessions.find(s=>s.id===currentId)
    const folder=sessionFolder(v,page)
    const sessions=folder ? [...browserSessions(this,v,page).values()].map(item=>item.session) : d.data.sessions
    const browsing=v.source && {
      browsing:true,selectedRoot:v.selectedRoot,
      canLink:v.sessionFolder!==v.listing.folder && !page?.needsSelection && currentId===d.data.current && !!currentId
    }
    const history=sessions.filter(s=>s.id!==currentId).map(s=>({
      id:s.id,title:sessionTitle(s),kind:sessionKind(s),...(!d.data.sessions.includes(s) ? {external:true} : {})
    }))
    return {...v.connectionFor(currentId),kind:binding && sessionKind(binding),currentId,
      currentTitle:binding && '当前'+sessionTitle(binding),detached:!!d.data.detached,
      history,...browsing,sessionFolder:folder && path.basename(folder),url:this.link(v,currentId),canReadLabels:!!this.bridge.sessionLabels,
      ...(page?.pinned ? {pageId:currentId} : {}),
      ...(page?.needsSelection ? {needsSelection:true,canDetect:!!this.detectSession && !!this.bridge.sessionLabels,
        foregroundEpoch:this.foregroundEpoch} : {})}
  }
  pageState(v,key,visible,displayed) { return readPage(this,v,key,visible,displayed) }
  async pageRequest(v,key,op,body) {
    try { return await requestFromPage(this,v,key,op,body) }
    catch (error) {
      if (error instanceof ProjectCancelled) return {cancelled:true}
      throw error
    }
  }
  state(v,page) {
    if (v.local) {
      const {folder,bound}=v.workspace
      const state=v.doc.state()
      const review=reviewContext(this,v)
      return {...state,local:true,folder:path.basename(folder),folderBound:bound,
        directory:bound ? path.relative(folder,v.workspace.documentDirectory(v.doc)) : '',materialRevision:v.materialRevision,
        folderParent:folderParent(folder,this.recentRoots,this.library),materialScope:materialScope(v),
        taskPendingCount:review ? taskPendingCount(review) : undefined,
        images:imageReferences(v,state.version),imageWindow:!!this.notify,session:fileConnection(this,v.doc)}
    }
    const d=v.task
    const state=v.doc.state()
    const session=this.sessionState(v,page)
    if (v.doc!==d && d.notice) state.notice=[state.notice,d.notice].filter(Boolean).join(' ')
    const binding=d.data.sessions.find(s=>s.id===session.currentId)
    const pending=binding?.desktop?.pending
    if (pending && pending===v.directoryCheck?.pending && v.directoryCheck.warning) {
      state.notice=[state.notice,v.directoryCheck.warning].filter(Boolean).join(' ')
    }
    v.workspace.mirror()
    const listing=v.listing ?? v.workspace
    const directory=listing===v.workspace ? v.workspace.directory :
      [v.workspace.name,v.workspace.directory].filter(Boolean).join('/')
    return {...state,folder:listing.name,directory,folderBound:v.workspace.bound,materialScope:materialScope(v),
      directoryView:v.doc.empty && listing.owner.workspace?.directoryView || undefined,
      taskPendingCount:v.workspace.bound ? taskPendingCount(v) : undefined,
      materialRevision:v.materialRevision,
      images:imageReferences(v,state.version),imageWindow:!!this.notify,
      folderParent:v.doc.empty && !listing.bound ? undefined : folderParent(listing.folder,this.recentRoots,this.library),
      canRenameFolder:canRenameFolder(listing),listingId:listingId(v),
      session}
  }
  visible(v,id=v.task?.data.current) {
    if (v.local) return
    // A visible poll may seed the menu after restart. Several windows can
    // be visible at once, so it cannot supersede an explicit selection.
    this.current ??= v
    const first=!v.lastVisible
    v.lastVisible=Date.now()
    if (id) v.seenPages.set(id,v.lastVisible)
    if (id===v.task.data.current) clearTimeout(v.fallback)
    if (first) this.onVisible?.(v.doc.id)
  }
  #selectedDocument(v) {
    // Invalidate older opens still checking Codex without reordering recent tasks.
    this.openOrder++
    if (!v.source) this.current=v
  }
  async request(v,op,body,pageKey) {
    let indexWarning, savedVersion
    if (v.local && !['save','decide','reveal','regenerate','taskreview','taskdecide','taskfeedback','taskopen','imagewindow'].includes(op)) {
      throw new Failure('请在菜单栏的「所有文件」中管理文档。',403)
    }
    const requiresId = (v.local || v.task.workspace) && (op==='save' || op==='decide')
    if ((requiresId || body.documentId!==undefined) && body.documentId!==v.doc.id) {
      throw new Failure('工作台已切换文档，请先核对当前文件。',409)
    }
    if (v.doc.empty && ['save','decide'].includes(op)) {
      throw new Failure('请先选择文档。',409)
    }
    const listing=v.listing ?? v.workspace
    const navigation=v.listing && v.listing!==v.workspace ? Object.create(v,{workspace:{value:listing},doc:{get:()=>v.doc}}) : v
    const scoped=pageKey && (!v.source || v.selectedRoot) && ['choose','switchfolder','select','create','trashdocument','movedocument','renamedocument'].includes(op)
    if ((scoped || body.listingId) && body.listingId!==listingId(v)) throw new Failure('目录已变化，请重新选择。',409)
    if (v.source) {
      if (['session','linkfolder','returnfolder'].includes(op)) return browserAction(this,v,pageKey,op,body)
      if (['sessionarchive','unbind','reconnect','bindoptions','bindsession','openincodex','regenerate'].includes(op)) {
        throw new Failure('请先返回当前会话的任务。',409)
      }
    }
    switch(op) {
      case 'imagewindow': {
        if (!this.notify || !body.documentId || v.doc.empty) throw new Failure('独立预览窗口不可用。',409)
        const name=imageName(v,body.imageId)
        // Only a service-issued image ID can be handed to the menu. The
        // viewer still loads through the scoped, image-only GET endpoint.
        const url=pageKey ? this.origin+'/d/'+pageKey+'/' : v.url
        this.notify({event:'imageWindow',imageName:name,fromSidebar:!v.local,
          url:url+'zoom.html?id='+body.imageId})
        return {ok:true}
      }
      case 'folders': case 'tasks': return {folders:await listFolders(this,v,op==='tasks')}
      case 'removerecent': case 'removetask': return removeFromList(this,v,body,op==='removetask')
      case 'trashfolder': case 'trashdocument': return askTrash(this,navigation,op==='trashfolder',body)
      case 'movefolder': case 'movedocument':
        requestRelocation(this,navigation,op,body)
        return {ok:true}
      case 'switchfolder': {
        const key=pageKey ?? v.key
        const target=browseFolder(this,v,key,folderChoice(this,v,body).folder)
        return {state:this.state(target,pageBinding(this,target,key))}
      }
      case 'documents': {
        if (!body.contents || !listing.bound || !v.doc.empty || !listing.owner.workspace?.directoryView)
          return listing.documentMenu(body.directoryKey)
        const items=listing.list(body.directoryKey)
        const root=listing.resolveDirectory(items.directoryKey), ignored=fileVisibility(this)
        items.directories=items.directories.filter(({name})=>!ignored.folder(path.join(root,name),name))
        items.documents=items.documents.filter(({name})=>!ignored.file(path.join(root,name),name))
        return items
      }
      case 'bindoptions': return bindOptions(this,v,body)
      case 'bindsession':
        await bindSession(this,v,body)
        break
      case 'sessionlabels': {
        // Use only this task's bindings. Recheck after the asynchronous lookup.
        const task=v.task, doc=v.doc
        const page=pageKey && pageBinding(this,v,pageKey)
        const sessions=()=>sessionFolder(v,page) ? [...browserSessions(this,v,page).values()].map(item=>item.session) : task.data.sessions.slice()
        const before=new Map(task.data.sessions.map(s=>[s,s.archived]))
        // Other workbenches in the same folder may be shown for navigation.
        // Only this task's own bindings qualify for the empty-chat check.
        const archiveCandidates=new Map(task.data.sessions.filter(s=>!s.archived).map(s=>[s.id,s]))
        const labels=(await this.bridge.sessionLabels(sessions(),{archiveCandidates})).map(label=>({...label}))
        if (v.task!==task || v.doc!==doc) return {labels:[]}
        const bound=new Set(sessions().map(s=>s.id))
        // Only apply a positive Codex result for an unchanged local binding.
        // A late label refresh cannot undo a newer archive or unarchive.
        for (const label of labels) {
          const binding=task.data.sessions.find(s=>s.id===label.id)
          if (!binding || !before.has(binding)) continue
          if (before.get(binding)!==binding.archived || v.connecting) label.archived=binding.archived
          else if (typeof label.archived==='boolean' && label.archived!==!!binding.archived) {
            setSessionArchived(this.bridge,v.source ?? v,binding,label.archived)
          } else if (binding.archived) label.archived=true
        }
        return {labels:labels.filter(s=>bound.has(s.id)).map(({id,title,project,archived})=>({
          id,title,project,...(typeof archived==='boolean' ? {archived} : {})
        }))}
      }
      case 'openincodex':
        if (!body.documentId || !this.link(v)) throw new Failure('请重新确认当前文档和会话。',409)
        v.workspace.recordOpen(++this.openOrder)
        this.current=v
        return {ok:true}
      case 'renamedocument': case 'renamefolder':
        requestRelocation(this,navigation,op,body)
        break
      case 'choose':
        chooseFolder(this,v,pageKey ?? v.key)
        return {ok:true}
      case 'reveal':
        if (body.scope!==undefined && body.scope!==materialScope(v)) throw new Failure('素材库已切换，请刷新列表。',409)
        this.notify?.({event:'revealMaterials',path:materialDirectory(v.doc,true,v.workspace)})
        return {ok:true}
      case 'select': case 'create':
        if (v.connecting || !body.documentId) throw new Failure('请先确认当前文档。',409)
        if (op==='create' && this.library.isDraftRoot(listing.folder)) {
          await this.prepareDrafts()
          if (v.connecting || v.doc.id!==body.documentId) throw new Failure('工作台已切换，请重新确认当前文档。',409)
        }
        if (v.source?.workspace.bound && v.source.workspace.folder===listing.folder) {
          v.source.workspace.selectFrom(listing,body.name,op==='create',body.directoryKey)
          v.source.browsers.delete(pageKey)
          v=v.source
        } else {
          listing.select(body.name,op==='create',body.directoryKey)
          if (v.source) v.workspace=listing
        }
        this.#selectedDocument(v)
        break
      case 'save': savedVersion=v.doc.save(body); break
      case 'regenerate': return regenerate(this,v,body)
      case 'taskopen': {
        const review=reviewContext(this,v)
        if (!review) throw new Failure('当前文档未关联可审阅的任务，请重新选择文档。',403)
        if (v.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
        const doc=openReviewDocument(review,body)
        if (doc.id===v.doc.id) break
        if (v.local) {
          if (!this.notify) throw new Failure('请在「所有文件」中重新打开文档。',409)
          // The native editor and its preferences are pinned to a single document.
          const {mode,picked,expanded,scroll}=body.panel ?? {}
          const strings=value=>Array.isArray(value) ? value.filter(s=>typeof s==='string') : []
          const panel={scope:body.scope,mode:['batch','spec'].includes(mode)?mode:'path',
            picked:strings(picked),expanded:strings(expanded),scroll:Number.isFinite(scroll)?scroll:0}
          const reviewState=JSON.stringify({id:doc.id,suggestionId:body.suggestionId,panel})
          this.notify({event:'reviewFile',docId:v.doc.id,path:doc.path,reviewID:doc.id,reviewState})
          return {native:true}
        }
        v.workspace.activate(doc,true,v.workspace.folder)
        this.#selectedDocument(v)
        break
      }
      case 'taskreview': case 'taskdecide': case 'taskfeedback': {
        const review=reviewContext(this,v)
        if (!review) throw new Failure('当前文档未关联可审阅的任务，请重新选择文档。',403)
        return taskReview(review,body,op)
      }
      case 'decide': {
        v.doc.decide(body)
        if (body.decision==='accept') {
          const w=reviewContext(this,v)?.workspace
          if (w?.bound) {
            try { indexWarning=publishIndex(w,agentScope(w)) }
            catch { indexWarning='正文已接受，无法核对关键决策索引所在的任务。' }
          }
        }
        break
      }
      case 'sessionarchive': {
        const {threadId,currentId,archived,documentId}=body
        const page=pageKey && pageBinding(this,v,pageKey)
        if (v.connecting || !documentId || currentId!==(page ? page.threadId : v.task.data.current) ||
            typeof archived!=='boolean' || typeof threadId!=='string' || !threadId) {
          throw new Failure('会话或文档已变化，请重新打开会话菜单。',409)
        }
        const binding=v.task.data.sessions.find(session=>session.id===threadId)
        if (!binding) throw new Failure('只能操作当前任务关联的会话。',403)
        const target=v.connectionFor(threadId)
        if (archived && target.busy) throw new Failure('会话正在处理请求，请在完成后归档。',409)
        if (archived && target.status==='archived') throw new Failure('会话已归档，请先取消归档。',409)
        v.sessionOperation='archive'
        try {
          await this.bridge.setArchived(threadId,archived,binding)
          setSessionArchived(this.bridge,v,binding,archived)
          return threadId===currentId ? {archived,session:this.sessionState(v,page)} : {archived}
        } catch (error) {
          if (error instanceof Failure) throw error
          throw new Failure(unavailable(error).message,503)
        } finally { v.sessionOperation=undefined }
      }
      case 'unbind': {
        const {threadId,currentId,documentId}=body
        if (v.connecting || !documentId || typeof threadId!=='string' || !threadId ||
            currentId!==v.task.data.current) {
          throw new Failure('会话或文档已变化，请重新确认解绑。',409)
        }
        await unbindSession(this,v,threadId)
        v=v.rootView ?? v
        break
      }
      case 'reconnect': case 'session': {
        if (v.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
        if (op==='session' && !['new','restore'].includes(body.action)) throw new Failure('请选择会话。')
        if (body.kind!==undefined && (op!=='session' || body.action!=='new' ||
            !['readonly','ordinary'].includes(body.kind))) throw new Failure('请选择新会话的权限模式。')
        const restore=op==='session' && body.action==='restore'
        const sharedNew=op==='session' && body.action==='new' && pageKey && pageBinding(this,v,pageKey).needsSelection
        if (op==='session' && !sharedNew && body.currentId!==undefined && body.currentId!==(v.task.data.current ?? null)) {
          throw new Failure('当前会话已变化，请重新选择。',409)
        }
        const order=++this.openOrder
        await this.connect(v,op==='reconnect' ? op : body.action,{chosen:body.threadId,kind:body.kind,
          order:restore ? order : undefined,
          openFolder:op==='reconnect' || sharedNew ? v.workspace.folder : undefined})
        if (order!==this.openOrder) return {cancelled:true}
        if (v.session.status==='connected') this.current=v
        // Browser user activation may have expired during verification. Use
        // the menu app's native deep link exactly once, after durable selection.
        if (restore && this.notify) {
          const state=this.state(v)
          if (state.session.currentId===body.threadId && state.session.url) {
            this.notify({event:'openWorkbench',url:state.session.url,browserUrl:v.url,docId:v.doc.id})
          }
          return state
        }
        if (!restore && v.session.status==='connected') v.workspace.recordOpen(order)
        break
      }
      default: throw new Failure('没有这个操作。',404)
    }
    const state=this.state(v)
    // A save response becomes the editor's base for any typing queued during
    // the write. Never acknowledge a different version reread from disk.
    if (op==='save' && state.version!==savedVersion) throw new Failure('保存期间文档已变化，请先核对最新内容。',409)
    if (indexWarning) state.warning=indexWarning
    if (op==='session'||op==='reconnect'||op==='bindsession'||
        op==='unbind' && body.threadId===body.currentId && state.session.currentId) state.openUrl=this.link(v)
    return state
  }
  list() {
    const result=this.library.list()
    result.recent=result.recent.map(doc=>({...doc,directory:recentDirectory(doc.path,this.recentRoots,this.library)}))
    return {...result,currentId:this.current?.doc.id??null}
  }
  async projects(options) {
    try { return await this.bridge.projects(options) }
    catch { throw new Failure('无法读取本机 Codex 工程。请检查 Codex，或在「默认会话工程」中选择「不指定工程」。',503) }
  }
  async findProject(id) {
    const project=(await this.projects()).find(p=>p.id===id)
    if (!project) throw new Failure('找不到所选工程。请从 Forma 菜单重新选择「默认会话工程」，或选择「不指定工程」。')
    return project
  }
  async projectRoots(projects) {
    if (!this.bridge.projects) return new Map()
    projects ??= await this.projects({allRoots:true})
    const roots=await indexProjectRoots(projects)
    // Update display paths without asking Codex on every editor refresh.
    this.recentRoots=roots
    return roots
  }
  projectForFolder(folder,docId) {
    return matchProject(this,folder,docId)
  }
  // Earlier releases stored only the project ID and display name. Resolve
  // by ID before a first draft, even if the menu's project list isn't ready.
  async prepareDrafts() {
    const selected=this.library.defaultProject
    if (!selected || this.library.projectPath) return
    const project=await this.findProject(selected.id)
    if (this.library.defaultProject?.id!==selected.id) throw new Failure('默认工程已更改，请重新打开草稿箱。',409)
    this.library.setDefaultProject(project)
  }
  async currentProject(doc) {
    if (!doc.data.current) return
    const active=doc.data.sessions.find(s=>s.id===doc.data.current)
    if (!active) throw new Failure('无法核对当前任务的会话关联。')
    if (active.kind!=='ordinary' || active.desktop) {
      if (!active.project) return
      const roots=(await this.bridge.projects({allRoots:true})).filter(p=>p.id===active.project.id)
      const project=roots.find(p=>p.path===active.project.path) ?? roots[0]
      if (!project) throw new Failure('找不到当前会话所属的 Codex 工程，请检查工程后重试。')
      return project
    }
    if (!isOrdinary(doc,active.id)) throw new Failure('无法核对当前任务的会话关联。')
    try { return await this.bridge.ordinaryProject(active.id) }
    catch (error) {
      // A deleted ordinary chat no longer has a project to look up.
      if (error.code!=='DELETED') throw error
    }
  }
  async projectForCreation(doc,action,openFolder,docId) {
    // An explicit choice without a source chat belongs to the selected folder.
    if (action==='new' && openFolder) return this.projectForFolder(openFolder,docId)
    if (action!=='new') {
      // Opening an existing file uses only a containing project. The menu
      // default applies to new drafts and explicit new-chat actions.
      if (!doc.data.initialProjectId) return openFolder ? this.projectForFolder(openFolder,docId) : undefined
      // Preserve an offline draft's original selection until an explicit retry.
      if (action==='resume') return this.findProject(doc.data.initialProjectId)
    } else {
      try {
        const project=await this.currentProject(doc)
        if (project) return project
      } catch (error) {
        throw new Failure(unavailable(error).message,503)
      }
    }
    const id=this.library.defaultProject?.id
    if (id) return this.findProject(id)
  }
  // Only the local Codex client can request these operations. Never route
  // chat IDs from the document's browser or process past conversation text.
  async fromThread(request) {
    const {action,threadId,version,edits,name}=request
    if (!['open','read','suggest','status','documents','batch','materials','material'].includes(action)) {
      throw new Failure('不支持此会话操作。')
    }
    if (typeof threadId!=='string' || !threadId) throw new Failure('会话编号无效。')
    const opening=action==='open'
    const targeted=opening && name!==undefined
    const order=opening ? ++this.openOrder : undefined
    const managedId=this.library.managedBinding(threadId)
    const owner=!managedId && this.library.ordinaryOwner(threadId)
    const selectionId=this.library.workbench(threadId)?.workspace.selection
    if (this.bridge.isArchived) {
      const info=managedId ? this.library.index.find(item=>item.id===managedId) : owner
      const record=info && this.library.record(info)
      const session=record?.data.sessions.find(s=>s.id===threadId)
      const previous=session?.archived
      const archived=await isArchived(this.bridge,threadId,!!previous)
      if (session && archived!==!!previous && session.archived===previous && record.data.sessions.includes(session)) {
        const view=this.views.get(record.id)
        if (view?.connecting) throw new Failure('正在切换会话，请稍后重试。',409)
        if (view) setSessionArchived(this.bridge,view,session,archived)
        else record.rememberArchive(session,archived)
      }
      if (archived || session?.archived) throw new Failure('会话已归档，请先取消归档。',409)
    }
    let doc
    if (managedId) {
      const result=managedReferences(this.library.home,request)
      if (result) return result
      // A managed chat can reopen its UI. It still uses the read-only
      // working copy and diff protocol, never the ordinary editing channel.
      if (!opening && action!=='status') throw new Failure('请在当前会话中使用文档工作副本提交修改建议。',403)
      doc=opening ? this.library.sessionOwner(managedId,targeted,threadId) : this.library.opened.get(managedId)
      if (!doc || doc.id!==managedId || !doc.data.sessions.some(s=>s.id===threadId && s.kind!=='ordinary')) {
        throw new Failure('无法核对会话关联，请从 Forma 菜单打开原文档。',409)
      }
    } else {
      try { await verifyOrdinary(this.bridge,threadId) }
      catch(e) { throw new Failure(unavailable(e).message,503) }
      // Simultaneous first opens can share one sidebar. Other requests must
      // never inherit a binding granted while verification was in flight.
      if ((!opening || owner) && (this.library.ordinaryOwner(threadId)!==owner || this.library.workbench(threadId)?.workspace.selection!==selectionId)) {
        throw new Failure(owner ? '会话已解绑，请重新打开工作台。' : '会话关联已变化，请重新读取任务。',409)
      }
      if (opening && !this.library.ordinaryOwner(threadId)) {
        if (name!==undefined) throw missingDocument(name)
        doc=this.library.startConversation(threadId)
      } else doc=this.library.ordinaryDocument(threadId,{opening,named:targeted})
    }
    if (doc.data.sessions.find(s=>s.id===threadId)?.archived) throw new Failure('会话已归档，请先取消归档。',409)
    // On a cold start even the previous document may no longer exist. Its
    // record identifies the selection, but must not block a different one.
    let previous
    const binding=this.library.workbench(threadId)?.workspace
    if (targeted && binding?.activeId && !this.views.has(doc.id)) {
      const active=this.library.index.find(item=>item.id===binding.activeId)
      if (!active?.path || !binding.members.includes(active.id)) throw new Failure('请核对当前任务的文档关联。',409)
      previous=this.library.record(active)
    }
    const v=this.view(doc,previous,undefined,threadId)
    // Polling the restored page may already be verifying this very chat.
    // Join that verification only. A manual switch must still block opens.
    if (opening && v.resuming?.id===threadId) {
      const board=this.library.workbench(threadId)
      await v.resuming.pending
      const current=this.library.workbench(threadId)
      if (!current || current.id!==board?.id || current.recordId!==doc.id ||
          current.workspace.selection!==binding?.selection || doc.data.current!==threadId ||
          !doc.data.sessions.some(s=>s.id===threadId && !s.archived)) {
        throw new Failure('工作台关联已变化，请重新打开。',409)
      }
    }
    if (v.connecting) throw new Failure('正在切换会话，请稍后重试。',409)
    // An editor retained across a root switch is display-only for this
    // command. All named operations still use the authenticated new root.
    const displayed=()=>v.workspace.owner.workspace?.display?.threadId===threadId && v.doc.empty
      ? sidebarView(this,v,v.keyFor(threadId)) : v
    const selection=()=>{
      const page=displayed()
      return {document:page.doc.name,kind:managedId?'readonly':'ordinary',...(page.doc.empty ? {empty:true} : {}),
        ...(page!==v ? {outsideTask:true} : v.workspace.directory ? {directory:v.workspace.directory} : {})}
    }
    if (opening) {
      if (order!==this.openOrder) {
        if (doc.data.current===threadId) return {...selection(),opening:false}
        throw new Failure('工作台已在另一个会话中打开。请重新选择要使用的会话。',409)
      }
      // Resolve a named request before activating a chat or focusing its tab.
      // A miss must leave even an empty sidebar untouched.
      const before=v.doc, folder=v.workspace.folder
      const select=targeted || before.empty && !binding?.selection && v.workspace.bound && displayed()===v
        ? await openingDocument(v.workspace,name) : undefined
      const changed=()=>order!==this.openOrder || v.doc!==before || v.workspace.folder!==folder || v.connecting ||
        !doc.data.sessions.some(session=>session.id===threadId && !session.archived)
      if (changed()) return {...selection(),opening:false}
      if (!select && !before.empty) before.sync()
      if (managedId) {
        if (doc.data.current!==threadId) await this.connect(v,'restore',{chosen:threadId})
        else if (!v.watching.has(threadId) || v.session.status!=='connected') await this.connect(v)
        if (v.session.status!=='connected') throw new Failure(v.session.message,503)
      } else {
        if (doc.data.current!==threadId) doc.attach(threadId)
        markConnected(v,{id:threadId,kind:'ordinary'})
      }
      if (changed()) return {...selection(),opening:false}
      if (select) select()
      else v.workspace.mirror()
      const launch=this.present(v,false,order)
      if (launch.cancelled) return {...selection(),opening:false}
      if (before!==v.doc) v.seenPages.delete(threadId)
      if (targeted || select) v.showDocument={threadId,id:v.doc.id}
      else if (v.showDocument?.threadId===threadId && v.showDocument.id!==v.doc.id) delete v.showDocument
      v.lastVisible=0
      this.notify?.({event:'openWorkbench',...launch})
      return {...selection(),opening:true}
    }
    const info=selection()
    const visible=Date.now()-v.seenPages.get(threadId)<5000
    if (doc.data.current!==threadId && !(visible && v.connectionFor(threadId).status==='connected')) {
      throw new Failure('文档已切换会话，请在这里重新打开工作台。',409)
    }
    if (action==='status') return {...info,visible:visible && v.showDocument?.threadId!==threadId,pending:displayed().doc.data.pending.length}
    const scope=agentScope(v.workspace)
    if (action==='documents') {
      // Named CLI operations stay relative to the task root. A browser's
      // navigation must never retarget an outstanding named edit.
      if (request.directory!==undefined && (!scope || request.scope!==scope)) {
        throw new Failure('请重新获取当前任务的文件列表，确认任务没有切换。',409)
      }
      const list=scope ? listAgentDocuments(v.workspace,request.directory) : {bound:false,documents:v.doc.empty ? [] : [
        {name:v.doc.name,current:true,pending:v.doc.data.pending.length}
      ]}
      return {...info,scope,folder:scope ? v.workspace.name : undefined,...list}
    }
    const named=action==='read' && (request.names!==undefined || name!==undefined || request.scope!==undefined)
    if (action==='batch' || action==='materials' || action==='material' || named) {
      if (!scope) throw new Failure('请先选择任务文件夹。',403)
      if (action==='materials') return {scope,folder:v.workspace.name,...readTaskMaterial(v.workspace,request)}
      if (request.scope!==scope) throw new Failure('请重新获取当前任务的文件列表，确认任务没有切换。',409)
      if (action==='batch') return submitDocuments(v.workspace,request.documents,request.directories,threadId,request.spec)
      if (action==='material') {
        const reading=request.create===undefined && request.version===undefined && request.text===undefined
        return {scope,...(reading ? readTaskMaterial(v.workspace,request,{editable:true}) : agentMaterial(v,request))}
      }
      const documents=readNamedDocuments(v.workspace,request.names===undefined ? [name] : request.names,threadId)
      v.workspace.mirror()
      return documents.length===1 ? {...info,scope,...documents[0]} : {...info,scope,documents}
    }
    if (v.doc.empty) throw new Failure('请先选择文档。',409)
    const {text}=v.doc.sync()
    v.workspace.mirror()
    if (action==='read') return {...info,scope,version:v.doc.synced,text,pendingEdits:v.doc.pendingEdits(threadId)}
    if (request.spec!==undefined || (Array.isArray(edits) && edits.some(e=>e?.decision!==undefined))) {
      throw new Failure('按决策送审请使用 batch。')
    }
    const target=v.workspace.byRevision(version)
    if (!target) throw new Failure('建议对应的文稿版本已过期，请重新读取原文档。')
    return {...info,document:target.name,added:target.suggest(version,edits,threadId),pending:target.data.pending.length}
  }
  async command(cmd) {
    try { return await this.nativeCommand(cmd) }
    catch (error) {
      if (error instanceof ProjectCancelled) return {cancelled:true}
      throw error
    }
  }
  async nativeCommand(cmd) {
    if (cmd.action==='allFiles') return allFiles(this,cmd.docId)
    if (cmd.action==='manageFile') return manageFile(this,cmd.file)
    if (cmd.action==='list') return this.list()
    if (cmd.action==='resolveMove' || cmd.action==='resolveRename') {
      resolveRelocation(this,cmd)
      return this.list()
    }
    if (cmd.action==='resolveTrash') {
      resolveTrash(this,cmd.decision)
      return this.list()
    }
    if (cmd.action==='browseFolder') {
      pickedFolder(this,cmd)
      return this.list()
    }
    if (cmd.action==='bindFolder') {
      const v=this.views.get(cmd.docId)
      if (!v) throw new Failure('请重新打开工作台后再选择文件夹。')
      const {confirmation}=await openFolder(this,v,cmd.path)
      if (confirmation) return {confirmation}
      return this.list()
    }
    if (cmd.action==='resolveFolder') {
      await resolveFolder(this,cmd.decision)
      return this.list()
    }
    if (cmd.action==='projects') {
      const selected=this.library.defaultProject
      // One lookup supplies every root for labels, but only the first
      // directory of each project belongs in the default-project menu.
      const all=await this.projects({allRoots:true})
      const primary=new Map()
      for (const p of all) if (!primary.has(p.id)) primary.set(p.id,p)
      const projects=[...primary.values()]
      await this.projectRoots(all)
      const current=selected && projects.find(p=>p.id===selected.id)
      if (current && selected===this.library.defaultProject &&
          (current.path!==this.library.projectPath || current.name!==selected.name)) {
        this.library.setDefaultProject(current)
        return {projects,...this.list()}
      }
      const {recent,defaultProject}=this.list()
      return {projects,defaultProject,recent}
    }
    if (cmd.action==='setDefaultSessionMode') {
      this.library.setDefaultSessionMode(cmd.mode)
      return {defaultSessionMode:this.library.defaultSessionMode}
    }
    if (cmd.action==='setDefaultProject') {
      this.library.setDefaultProject(cmd.projectId==null ? null : await this.findProject(cmd.projectId))
      return this.list()
    }
    if (cmd.action==='showDrafts') {
      await this.prepareDrafts()
      return {draftsPath:this.library.draftDirectory(true)}
    }
    if (!['new','newDraft','open','browser'].includes(cmd.action)) throw new Failure('无法识别的菜单操作。')
    const useBrowser=cmd.action==='browser'
    const order=++this.openOrder
    if (useBrowser && this.current && (!cmd.docId || this.current.doc.id===cmd.docId)) return this.present(this.current,true,order)
    const active=this.current
    if (cmd.action==='new' && active?.workspace.bound && !this.library.isDraftRoot(active.workspace.folder) &&
        !this.library.isDraftTask(active.workspace.folder)) {
      if (active.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
      active.workspace.createUntitled()
      return this.present(active,false,order)
    }
    const creating=cmd.action==='new' || cmd.action==='newDraft'
    if (creating) await this.prepareDrafts()
    const doc=creating ? this.library.newDocument() : this.library.open(cmd)
    const {task,threadId}=creating ? {task:doc} : this.taskFor(doc,{picked:true})
    let preferred=threadId && threadId!==task.data.current ? {id:threadId} : undefined
    if (cmd.action==='open' && (task.data.current || task.data.detached && task.data.sessions.length) && this.bridge.isArchived) {
      const file=doc.path, current=task.data.current
      preferred={...preferred,archived:await this.selectedArchived(task,threadId)}
      if (order!==this.openOrder || file!==doc.path || task.data.current!==current) {
        throw new Failure('任务已变化，请重新打开文档。',409)
      }
    }
    const v=await this.openSelection(doc,task,preferred,useBrowser,creating)
    return this.present(v,useBrowser,order)
  }
  selectDocument(doc,task,threadId) {
    const v=this.view(task,doc,undefined,threadId)
    if (v.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
    if (v.doc.id!==doc.id) {
      if (v.workspace.bound) v.workspace.activate(doc,true,v.workspace.folder)
      else v.workspace.activate(doc,false) // Only the file chosen by the native picker.
    }
    return v
  }
  async openSelection(doc,task,preferred,useBrowser=false,creating=false) {
    const v=this.selectDocument(doc,task,preferred?.id)
    if (!useBrowser || v.task.data.current && !v.watching.has(v.task.data.current)) {
      await this.connect(v,preferred?.startNew ? 'new' : 'resume',{chosen:preferred?.id,archived:preferred?.archived,kind:preferred?.kind,
        fileLaunch:preferred?.fileLaunch,openFolder:creating ? undefined : v.workspace.folder})
    }
    return v
  }
  taskFor(doc,options) {
    const [first]=fileBindings(this.library,doc,options)
    if (first) return {task:this.library.record(first[1]),threadId:first[0]}
    // An offline editor can resume without inventing a conversation.
    const offline=this.offlineOwner(doc)
    if (offline) return {task:this.library.record(offline)}
    return {task:doc.workspace ? this.library.independentTask(doc) : doc}
  }
  offlineOwner(doc) {
    return this.library.index.find(row=>!row.threadIds?.length && !row.workspace?.closed &&
      row.workspace?.members.includes(doc.id) && containsDirectory(row.workspace.folder,path.dirname(doc.path)))
  }
  async selectedArchived(task,id=task.data.current ?? task.data.sessions[0]?.id) {
    const session=task.data.sessions.find(s=>s.id===id)
    const previous=session?.archived
    const archived=!!id && await isArchived(this.bridge,id,!!previous)
    return session?.archived===previous ? archived : !!session?.archived
  }
  present(v,useBrowser,order) {
    // Verification may finish after a newer menu, Files or sidebar choice.
    if (order!==this.openOrder) return {cancelled:true}
    const {doc}=v
    v.workspace.recordOpen(order,v.session.status==='connected')
    this.current=v.rootView ?? v
    v.browsers.delete(v.key)
    clearTimeout(v.fallback)
    const deep=useBrowser ? null : this.link(v)
    const browserUrl=v.url
    if (deep) {
      v.fallback=setTimeout(()=>{
        if (this.current===v && v.url===browserUrl) this.notify?.({event:'fallback',docId:doc.id,browserUrl,
          message:'还没有检测到「'+doc.name+'」的工作台。要在浏览器中打开吗？'})
      },this.timeout)
      v.fallback.unref()
    }
    return {...this.list(),url:deep||v.url,browserUrl:v.url,docId:doc.id,warning:!useBrowser && !deep ? v.session.message : undefined}
  }
  async close() {
    this.closed=true
    clearTimeout(this.cleanupTimer)
    clearInterval(this.timer)
    for (const job of this.generating.values()) job.abort()
    for (const v of this.views.values()) {
      clearTimeout(v.fallback)
      delete v.directoryCheck
      v.watching.clear()
    }
    await this.bridge.close()
  }
}
