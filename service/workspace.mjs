import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {Failure} from './failure.mjs'
import {containsDirectory,documentFolderName} from './task-directories.mjs'

const markdown = /\.(?:md|markdown)$/i
const order = new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'})
export const validName = name => typeof name==='string' && !name.startsWith('.') &&
  !/[\\/:\x00-\x1f\x7f]/.test(name) && markdown.test(name) && name.isWellFormed()

// A task can outlive its last file. Keep the workbench and materials usable
// without making another untitled file or exposing the deleted working copy.
function emptyDocument(owner,binding=owner.workspace) {
  const {closed,single}=binding
  const id=(closed ? 'closed-' : single ? 'start-' : 'empty-')+(binding.selection ?? owner.id)
  return {empty:true,id,name:'选择文档',data:{pending:[]},synced:id,sources:new Map([[id,'']]),
    state:()=>({empty:true,id,name:'选择文档',text:'',version:id,suggestions:[],
      canCreateDraft:single && !closed || undefined})}
}

// Once the file and index are committed, every open task must use its new
// selection, even when publishing one chat's working copy fails.
export function applyFileChanges(app,patches,switches) {
  app.visibilityRevision=(app.visibilityRevision ?? 0)+1
  const changed=[]
  for (const [record,{workspace:binding}] of patches) {
    if (!binding) continue
    const view=app.views.get(record.recordId ?? record.id)
    const workspace=view?.editors.get(record.threadId ?? record.threadIds?.[0] ?? null) ?? (!record.threadId && view?.workspace)
    if (!workspace) continue
    workspace.folder=binding.folder
    workspace.bound=!binding.single
    if (switches.has(record.id)) {
      workspace.doc=switches.get(record.id) ?? emptyDocument(workspace.owner)
      changed.push(workspace)
    }
  }
  let failed=false
  for (const workspace of changed) {
    try { workspace.mirror() } catch { failed=true }
  }
  if (failed) throw new Failure('文件操作已完成，部分会话工作副本未更新。请检查存储权限后刷新工作台。',500)
}

// Filesystem operations shared by a task and the independent file browser.
// Listing and managing files must not select a document or start a chat.
export class FileArea {
  constructor(library,folder,bound) {
    this.library=library
    this.folder=folder
    this.bound=bound
  }
  adjacent(filename,staged) {
    const folder=path.dirname(filename)
    const names=this.names(folder)
    const i=names.indexOf(path.basename(filename))
    if (i<0) throw new Failure('文档已变化，请重新打开列表。',409)
    const name=names[i+1] ?? names[i-1]
    if (name) return this.openDocument(folder,name,false,staged)
  }
  // Only paths from the native folder picker can add a directory. A link to
  // a single file must not silently grant access to its siblings.
  checkedFolder(folder) {
    const home=this.library.home
    let real
    try { real=fs.realpathSync.native(folder) } catch { throw new Failure('找不到任务文件夹，请重新选择。') }
    if (real!==folder || !fs.statSync(real).isDirectory() || real===path.parse(real).root ||
        (real===home || real.startsWith(home+path.sep)) &&
        !this.library.isDraftRoot(real) && !this.library.isDraftTask(real) &&
        !real.startsWith(this.library.localDraftsPath+path.sep)) {
      throw new Failure('请选择本地文档文件夹。',403)
    }
    return real
  }
  documentDirectory(doc) {
    const dir=doc.empty ? this.folder : path.dirname(doc.path)
    if (dir!==this.folder && (!this.bound || this.library.isDraftRoot(this.folder) ||
        !containsDirectory(this.folder,dir))) throw new Failure('这份文档不在当前任务下，请重新选择。',403)
    return this.checkedFolder(dir)
  }
  names(folder) {
    return fs.readdirSync(this.checkedFolder(folder),{withFileTypes:true})
      .filter(entry=>entry.isFile() && validName(entry.name))
      .map(entry=>entry.name).sort(order.compare)
  }
  documentEntries(folder,browse=true) {
    if (!this.bound || !containsDirectory(this.folder,folder)) throw new Failure('请核对任务目录。',403)
    this.checkedFolder(folder)
    const flatDrafts=this.library.isDraftRoot(this.folder)
    let entries
    try { entries=fs.readdirSync(folder,{withFileTypes:true}) }
    catch { throw new Failure('无法读取此目录，请检查访问权限或重新打开文档列表。',403) }
    const names=entries.filter(e=>e.isFile() && validName(e.name)).map(e=>e.name).sort(order.compare)
    const directories=browse && !flatDrafts ? entries.filter(e=>e.isDirectory() && documentFolderName(e.name))
      .map(e=>e.name).sort(order.compare) : []
    const members=new Set(this.owner.workspace?.members || [])
    const pending=new Map()
    for (const item of this.library.index) {
      if (!item.path || !members.has(item.id) || path.dirname(item.path)!==folder) continue
      pending.set(item.name,this.library.pendingCount(item))
    }
    const opened=new Map()
    for (const doc of this.library.opened.values()) {
      if (doc.path && path.dirname(doc.path)===folder) opened.set(doc.name,doc)
    }
    return {directories,documents:names.map(name=>({
      name,current:this.doc.path===path.join(folder,name),pending:opened.get(name)?.data.pending.length ?? pending.get(name) ?? 0,
      ...(flatDrafts && name!==this.doc.name ? {canRename:false} : {})
    }))}
  }
  documentPath(folder,name,create) {
    this.checkedFolder(folder)
    if (!validName(name) || Buffer.byteLength(name)>255) throw new Failure('请使用有效的 Markdown 文件名。')
    const filename=path.join(folder,name)
    if (create) {
      if (this.library.index.some(d=>d.path===filename)) throw new Failure('该名称已有文档记录，请换个名称。')
      if (fs.lstatSync(filename,{throwIfNoEntry:false})) throw new Failure('这个文件名已经存在，请换个名称。',409)
    }
    return filename
  }
  openDocument(folder,name,create,staged) {
    const filename=this.documentPath(folder,name,create)
    if (create) {
      try { this.library.reserveDocument(filename,staged) }
      catch(e) {
        if (e.code==='EEXIST') throw new Failure('这个文件名已经存在，请换个名称。')
        throw e
      }
    }
    let st
    try { st=fs.lstatSync(filename) } catch { throw new Failure('找不到这份文档，请刷新列表。',404) }
    if (!st.isFile() || st.nlink!==1 || path.dirname(fs.realpathSync.native(filename))!==folder) {
      throw new Failure('只支持任务文件夹里的普通 Markdown 文件。',403)
    }
    return this.library.open({path:filename,staged})
  }
}

// The original record owns the Codex working directory and chat history.
// Documents share the folder's materials but keep their own revisions and suggestions.
export class Workspace extends FileArea {
  #directories=new Map()
  constructor(library,owner,selected,binding=owner.workspace) {
    super(library)
    this.owner=owner
    const active=binding?.activeId
    this.doc=selected ?? (active===null ? emptyDocument(owner,binding) :
      active && active!==owner.id ? library.open({docId:active,background:true}) : owner.original ?? owner)
    this.folder=binding?.folder ?? path.dirname(this.doc.path)
    this.bound=binding ? !binding.single :
      library.isDraftRoot(this.folder) || library.isDraftTask(this.folder)
    if (this.doc.empty && !binding.closed) this.checkedFolder(this.folder)
    if (!this.doc.empty && path.dirname(this.doc.path)!==this.folder) {
      // A named launch may only have the previous selection's metadata.
      // Its old directory need not exist to look up a different document.
      if (this.doc.synced || !this.bound || library.isDraftRoot(this.folder) ||
          !containsDirectory(this.folder,path.dirname(this.doc.path))) this.documentDirectory(this.doc)
    }
    if (selected && (active===undefined ? owner.id : active)!==selected.id) this.remember(selected,this.folder,!this.bound)
    this.mirror()
  }
  get unbound() { return !this.bound && this.doc.empty && !this.owner.workspace.closed }
  get name() { return !this.bound && this.doc.empty ? '选择文件夹' : path.basename(this.folder) || this.folder }
  mirror() { if (this.doc.synced) this.owner.publish(this.doc) }
  // Browsing a descendant never changes the bound task, working copy or
  // current document. Keys are scoped to this view and the directory identity.
  get directory() {
    if (!this.bound || this.doc.empty || path.dirname(this.doc.path)===this.folder) return ''
    return path.relative(this.folder,this.documentDirectory(this.doc))
  }
  #directoryKey(dir) {
    if (dir===this.folder) return 'root'
    const entry=fs.lstatSync(dir,{bigint:true,throwIfNoEntry:false})
    if (!entry?.isDirectory()) return
    const key=createHash('sha256').update([this.owner.id,this.folder,dir,entry.dev,entry.ino].join('\0')).digest('base64url')
    this.#directories.set(key,dir)
    return key
  }
  resolveDirectory(key) {
    if (!this.bound) throw new Failure('请先从顶部选择任务文件夹。',403)
    // Older pages send no key. Their actions must target the very same
    // directory as their keyless listing, including after a nested selection.
    if (key===undefined) return this.documentDirectory(this.doc)
    if (key==='root') return this.checkedFolder(this.folder)
    const dir=this.#directories.get(key)
    if (!dir || this.library.isDraftRoot(this.folder) || !containsDirectory(this.folder,dir) ||
        this.#directoryKey(this.checkedFolder(dir))!==key) {
      throw new Failure('子目录已变化，请重新打开文档列表。',409)
    }
    return dir
  }
  // The menu needs a path to every document, including through empty
  // intermediate levels. Do not open files or add them to the task index.
  async #hasMarkdown(folder) {
    const stack=[folder]
    while (stack.length) {
      const dir=stack.pop()
      let entries
      try {
        this.checkedFolder(dir)
        entries=await fs.promises.readdir(dir,{withFileTypes:true})
      } catch { continue }
      for (const entry of entries) {
        if (entry.isFile() && validName(entry.name)) return true
        if (entry.isDirectory() && documentFolderName(entry.name)) stack.push(path.join(dir,entry.name))
      }
    }
    return false
  }
  async documentMenu(directoryKey) {
    const result=this.list(directoryKey)
    if (!result.directories?.length) return result
    const folder=this.resolveDirectory(result.directoryKey)
    const visible=[]
    for (const entry of result.directories) {
      if (await this.#hasMarkdown(path.join(folder,entry.name))) visible.push(entry)
    }
    if (this.resolveDirectory(result.directoryKey)!==folder) throw new Failure('任务已变化，请重新打开文档列表。',409)
    return {...result,directories:visible}
  }
  list(directoryKey,browse=true) {
    if (!this.bound) {
      if (directoryKey!==undefined) throw new Failure('请先选择任务文件夹。',403)
      return {bound:false,...(this.unbound ? {canCreateDraft:true} : {}),documents:this.doc.empty ? [] :
        [{name:this.doc.name,current:true,pending:this.doc.data.pending.length}]}
    }
    return this.listFolder(this.resolveDirectory(directoryKey),browse)
  }
  listFolder(folder,browse=true) {
    const {documents,directories}=this.documentEntries(folder,browse)
    const navigation={}
    if (browse && !this.library.isDraftRoot(this.folder)) {
      navigation.directories=directories.flatMap(name=>{
        const key=this.#directoryKey(path.join(folder,name))
        return key ? [{name,key}] : []
      })
      navigation.directoryKey=this.#directoryKey(folder)
      if (folder!==this.folder) {
        navigation.directory=path.relative(this.folder,folder)
        navigation.parentKey=this.#directoryKey(path.dirname(folder))
      }
    }
    return {bound:this.bound,...navigation,documents}
  }
  bind(folder) {
    if (this.unbound && !this.names(folder).length) {
      this.library.select(this.owner,{folder,activeId:null,members:[]})
      this.folder=folder
      this.bound=true
      this.doc=emptyDocument(this.owner)
      this.mirror()
      return
    }
    return this.#choose(staged=>this.folderDocument(folder,staged))
  }
  // Only after Codex confirms the move, publish the destination, membership
  // and recent order in a single index replacement.
  rebind(folder,session,project,order,desktop) {
    const {owner,library}=this
    const staged=[], original={...session}
    let persisted=false
    try {
      const doc=this.folderDocument(folder,staged)
      folder=path.dirname(doc.path)
      owner.publish(doc)
      if (desktop || session.desktop || session.kind!=='ordinary' &&
          (session.project?.id!==project?.id || session.project?.path!==project?.path)) {
        if (session.kind!=='ordinary') session.projectTag ??= !!session.project
        if (desktop) session.desktop=desktop
        else delete session.desktop
        if (project) session.project={id:project.id,path:project.path}
        else delete session.project
        owner.persist()
        persisted=true
      }
      library.select(owner,{folder,activeId:doc.id,members:[doc.id],single:false,openOrder:order},staged)
      this.folder=folder
      this.bound=true
      this.doc=doc
    } catch (error) {
      delete session.desktop
      delete session.project
      delete session.projectTag
      Object.assign(session,original)
      try {
        if (persisted) owner.persist()
        this.mirror()
      } finally {
        library.discardStaged(staged)
      }
      throw error
    }
  }
  // Resolving the first document must not move the current conversation
  // when the user chose to open this folder in a separate chat.
  folderDocument(folder,staged) {
    if (typeof folder!=='string' || !path.isAbsolute(folder)) throw new Failure('请选择任务文件夹。')
    const names=this.names(folder)
    const name=this.doc.path && path.dirname(this.doc.path)===folder && names.includes(this.doc.name) ? this.doc.name : names[0]
    return name ? this.openDocument(folder,name,false,staged) : this.untitledDocument(folder,staged)
  }
  createUntitled() {
    return this.#choose(staged=>this.untitledDocument(this.folder,staged))
  }
  untitledDocument(folder,staged) {
    this.checkedFolder(folder)
    if (this.library.isDraftRoot(folder)) return this.startDraft(undefined,staged)
    const used=new Set(this.library.index.map(d=>d.path))
    for (let i=1;;i++) {
      const name='未命名'+(i===1?'':' '+i)+'.md'
      const file=path.join(folder,name)
      if (!used.has(file) && !fs.lstatSync(file,{throwIfNoEntry:false})) return this.openDocument(folder,name,true,staged)
    }
  }
  startDraft(name,staged) {
    const file=this.library.createDraftFile(name,staged)
    return this.openDocument(path.dirname(file),path.basename(file),false,staged)
  }
  selectFrom(listing,name,create,directoryKey) {
    if (!this.bound || this.folder!==listing.folder) throw new Failure('任务已变化，请重新选择文档。',409)
    const key=this.#directoryKey(listing.resolveDirectory(directoryKey))
    if (!key) throw new Failure('子目录已变化，请重新打开文档列表。',409)
    return this.select(name,create,key)
  }
  select(name,create=false,directoryKey) {
    // A flat legacy draft may start a new draft directory, without gaining
    // permission to enumerate other single files in the inbox.
    const start=create && directoryKey===undefined &&
      (this.unbound || this.library.isDraftRoot(this.folder) && !this.owner.workspace?.closed)
    const folder=start ? this.folder : this.resolveDirectory(directoryKey)
    if (create && typeof name==='string') {
      name=name.trim()
      if (!name) throw new Failure('请输入文档名称。')
      if (!markdown.test(name)) name+='.md'
      if (this.library.isDraftRoot(this.folder)) return this.#choose(staged=>this.startDraft(name,staged))
    }
    return this.#choose(staged=>this.openDocument(folder,name,create,staged),this.folder)
  }
  selectExisting(file) {
    const folder=path.dirname(file)
    if (!this.bound || !containsDirectory(this.folder,folder)) throw new Failure('文档不在当前任务中。',403)
    return this.#choose(staged=>this.openDocument(folder,path.basename(file),false,staged),this.folder)
  }
  // The new file and working copy must both be ready before the index
  // announces a new selection. A failed choice can be retried by name.
  #choose(open,folder) {
    const staged=[]
    try {
      const doc=open(staged)
      return this.activate(doc,true,folder,staged)
    } catch (error) {
      try { this.mirror() } finally { this.library.discardStaged(staged) }
      throw error
    }
  }
  // Named background reads and drafts join the task without selecting a
  // different file, publishing its contents or changing the folder order.
  track(docs,staged) {
    const binding=this.owner.workspace ?? {folder:this.folder,activeId:this.doc.id,members:[this.doc.id]}
    const members=new Set(binding.members)
    for (const doc of docs) members.add(doc.id)
    if (staged.length || members.size!==binding.members.length) {
      this.library.select(this.owner,{...binding,members:[...members]},staged)
    }
  }
  activate(doc,bound=true,folder=path.dirname(doc.path),staged) {
    if (folder!==path.dirname(doc.path)) {
      if (folder!==this.folder || !bound) throw new Failure('任务已变化，请重新选择文档。',409)
      this.documentDirectory(doc)
    }
    if (staged) this.owner.publish(doc)
    this.remember(doc,folder,!bound,staged)
    this.folder=folder
    this.bound=bound
    this.doc=doc
    if (!staged) this.mirror()
    return doc
  }
  remember(doc,folder,single=false,staged) {
    const previous=!this.owner.workspace?.closed && this.owner.workspace?.folder===folder ? this.owner.workspace : undefined
    const members=new Set(previous?.members)
    if (!previous && this.owner.path && path.dirname(this.owner.path)===folder) members.add(this.owner.id)
    if (this.folder===folder && !this.doc.empty) members.add(this.doc.id)
    members.add(doc.id)
    this.library.select(this.owner,{folder,activeId:doc.id,members:[...members],single,
      ...(previous?.history ? {history:previous.history} : {}),
      ...(previous?.selection ? {selection:previous.selection} : {}),
      ...(previous?.scopeOwner ? {scopeOwner:previous.scopeOwner} : {}),
      openOrder:previous?.openOrder,recentOrder:previous?.recentOrder,
      removedAt:previous?.removedAt,taskRemovedAt:previous?.taskRemovedAt},staged,doc.id)
  }
  recordOpen(order,connected=true) {
    const binding=this.openRecord(order,connected && this.owner.data.current)
    if (binding) this.library.select(this.owner,binding,[],this.doc.id)
  }
  openRecord(order,connected) {
    if (this.owner.workspace?.closed || this.library.isDraftRoot(this.folder)) return
    // Single-file opens can share a conversation without authorizing a
    // directory listing, sibling reads, or a shared material library.
    const binding=this.owner.workspace ?? {folder:this.folder,activeId:this.doc.id,members:[this.doc.id],single:!this.bound}
    // An offline open belongs in recents, but must not replace the last
    // successfully opened chat for this folder.
    const field=connected ? 'openOrder' : 'recentOrder'
    if ((binding[field]??0)>=order) return
    return {...binding,[field]:order}
  }
  byRevision(key) {
    if (!this.doc.empty && this.doc.sources.has(key)) return this.doc
    // Do not inspect unselected files in the folder.
    const ids=this.owner.workspace?.members || []
    const records=new Map(this.library.index.map(info=>[info.id,info]))
    let unavailable
    for (const id of ids) {
      const info=records.get(id)
      if (!info?.path || !containsDirectory(this.folder,path.dirname(info.path))) continue
      try {
        const doc=this.library.recordForRevision(info,key)
        if (doc) return doc
      } catch (error) {
        // An unrelated damaged record cannot identify this revision.
        // Retain the failure if no other member can prove ownership.
        if (!(error instanceof Failure)) throw error
        unavailable??=error
      }
    }
    if (unavailable) throw unavailable
  }
}
