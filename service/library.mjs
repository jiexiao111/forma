import * as fs from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { finishWrite } from './file-sync.mjs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { revision, snapshot, instructions, decode, proposals, reviewItems, reviewSelection,
  merge, ownEdits, continueEdit, queueEdits } from './review.mjs'
import { containsDirectory } from './task-directories.mjs'
import { identifyWorktree, observedTree } from './worktree-identity.mjs'
import {rememberOrigins,indexProgress} from './spec.mjs'
import {AcceptanceInterrupted,Failure} from './failure.mjs'
import {loadStore,planStore,snapshotStore} from './workbench-store.mjs'
export {Failure}

export const MAX_BYTES = 8 * 1024 * 1024
const markdown=/\.(md|markdown)$/i
const taskName=name=>name && !name.startsWith('.') && !/(^|\.)assets$/i.test(name) && !/[\\/:\x00-\x1f\x7f]/.test(name)
// Older indexes store only the first ordinary chat. Keep it readable as
// well as the complete list when the task has more than one ordinary chat.
export function isOrdinary(item,threadId) {
  return !!threadId && (item.ordinaryThreadId===threadId ||
    Array.isArray(item.ordinaryThreadIds) && item.ordinaryThreadIds.includes(threadId))
}

// Older Forma-created read-only bindings lack an explicit kind.
export const sessionKind = s => s.kind==='ordinary' ? 'ordinary' : 'readonly'

// Joining a task can change the reference counts of nested files without
// touching the Markdown. Recency and the active file have no such effect.
function changedMemberRoots(previous,current) {
  const root=task=>task && !task.single && !task.closed ? task.folder : undefined
  const from=root(previous),to=root(current)
  if (from!==to) return [from,to].filter(Boolean)
  if (!from) return []
  const before=previous.members,after=current.members
  if (before===after || before.length===after.length && before.every((id,i)=>id===after[i])) return []
  return [from]
}

// A folder binding can be hosted by a draft outside the task. Track the
// folder itself, independently of that first document and its conversation.
function trackFolder(workspace,previous) {
  if (!workspace || workspace.closed) return workspace
  const same=previous?.folder===workspace.folder
  const worktree=observedTree(same ? previous.worktree : undefined,workspace.folder)
  if (worktree===undefined && workspace.worktree===undefined) return workspace
  return {...workspace,worktree,shared:workspace.shared || (same ? previous.shared : undefined)}
}

// Keep recency independent of creation dates, polling and wall-clock changes.
// In older records the current chat may not be the first entry.
function withCurrent(data,session) {
  const rest=data.sessions.filter(s=>s.id!==session.id)
  const previous=rest.findIndex(s=>s.id===data.current)
  if (previous>0) rest.unshift(...rest.splice(previous,1))
  const updated={...data,current:session.id,sessions:[session,...rest]}
  delete updated.lastOrdinary
  delete updated.detached
  delete updated.initialProjectId
  return updated
}

// Stage the verified directory together with the selection. A failed index
// write must leave both the in-memory and on-disk history unchanged.
function withVerifiedCurrent(data,{session,project}) {
  if (!data.sessions.includes(session) || project && project.id!==session.project?.id) {
    throw new Failure('会话已变化，请重新选择。',409)
  }
  return withCurrent(data,project ? {...session,project,desktop:undefined} : session)
}

export function atomicWrite(file, body, mode = 0o600, check) {
  const tmp = path.join(path.dirname(file), '.forma-' + randomUUID() + '.tmp')
  const fd = fs.openSync(tmp,'wx',0o600)
  try {
    try {
      fs.writeFileSync(fd,body)
      finishWrite(fd,mode)
    } finally { fs.closeSync(fd) }
    if (check) check(tmp)
    fs.renameSync(tmp,file)
  } finally {
    try { fs.unlinkSync(tmp) } catch (e) { if (e.code !== 'ENOENT') throw e }
  }
}

function readJson(file, initial) {
  try { return JSON.parse(fs.readFileSync(file,'utf8')) }
  catch (e) { if (e.code === 'ENOENT') return initial; throw new Failure('文档关联信息无法读取，请保留原文件并检查本地数据。') }
}

function diskVersion(body) {
  return createHash('sha256').update(body).digest('hex')
}

// A failed move or Trash request can return after another file has taken
// its place. Rollback must prove the same identity as startup recovery.
function matchesOperation({file,identity}) {
  try {
    const entry=fs.lstatSync(file,{bigint:true})
    return [entry.dev,entry.ino,entry.birthtimeNs].join('/')===identity &&
      (entry.isDirectory() || (entry.isFile() && entry.nlink===1n)) &&
      fs.realpathSync.native(file)===file
  } catch { return false }
}

const fileIdentity=stat=>[stat.dev,stat.ino,stat.birthtimeMs].join('/')

// Reviews use normalized text. Delivery must predict the exact UTF-8 bytes
// saved by the editor, including when a batch is accepted in several steps.
export function documentSource(raw) {
  return {text:raw.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n'),bom:raw.startsWith('\uFEFF'),crlf:raw.includes('\r\n')}
}

export function documentBody(text,{bom,crlf}) {
  return (bom?'\uFEFF':'') + (crlf?text.replaceAll('\n','\r\n'):text)
}

export function readFile(file,{rejectLinks=false}={}) {
  let fd
  try {
    // O_NOFOLLOW protects only the leaf. A Finder change can also replace
    // an ancestor of a previously selected document with a directory link.
    if (fs.realpathSync.native(file)!==file) throw new Failure('文档位置已变化，请重新选择原文件。',403)
    const noLinks=rejectLinks && process.platform==='darwin' ? 0x20000000 : fs.constants.O_NOFOLLOW
    fd = fs.openSync(file,fs.constants.O_RDONLY | noLinks | fs.constants.O_NONBLOCK)
    const stat = fs.fstatSync(fd)
    if (rejectLinks && stat.nlink!==1) throw new Failure('只支持任务文件夹里的普通 Markdown 文件。',403)
    if (!stat.isFile()) throw new Failure('请选择普通 Markdown 文件。')
    if (stat.size > MAX_BYTES) throw new Failure('这份文档超过了当前支持的 8 MB。')
    const bytes = fs.readFileSync(fd)
    if (bytes.includes(0)) throw new Failure('请选择 UTF-8 编码的 Markdown 文件。')
    if (!isUtf8(bytes)) throw new Failure('这份文档不是有效的 UTF-8 文本。')
    return {...documentSource(bytes.toString('utf8')),version:diskVersion(bytes),mode:stat.mode,identity:fileIdentity(stat)}
  } catch(e) {
    if (e instanceof Failure) throw e
    if (e.code === 'ENOENT') throw new Failure('找不到这份文档，可能已被移动或删除。请重新打开。',404)
    throw new Failure('无法读取原文件，请检查位置与访问权限。',403)
  } finally { if(fd !== undefined) fs.closeSync(fd) }
}

function conflict() { throw new Failure('磁盘中的文档已变化，请先核对最新内容。',409) }

export class Library {
  cleanupBlocked=new Set()
  constructor(home,{initialize=true}={}) {
    this.home = path.resolve(home)
    this.localDraftsPath = path.join(this.home,'Drafts')
    this.indexPath = path.join(this.home,'library.json')
    if (initialize) {
      for (const dir of [this.home,this.localDraftsPath,path.join(home,'Records'),path.join(home,'Sessions')]) {
        fs.mkdirSync(dir,{recursive:true,mode:0o700})
      }
    }
    this.fileOperationPath = path.join(this.home,'pending-file-operation.json')
    if (initialize) this.#recoverFileOperation()
    const raw=readJson(this.indexPath,[])
    Object.assign(this,loadStore(raw,this.home))
    if (initialize && Array.isArray(raw) && raw.length) {
      // Credentials, originals and revision records are immutable inputs to
      // migration. Keep the exact old index before replacing it atomically.
      const backup=path.join(this.home,'Backups')
      fs.mkdirSync(backup,{recursive:true,mode:0o700})
      for (const name of ['library','workbench']) {
        const file=path.join(this.home,name+'.json')
        if (name==='workbench' && !fs.existsSync(file)) continue
        const original=fs.readFileSync(file)
        const target=path.join(backup,name+'-v1-'+diskVersion(original)+'.json')
        if (!fs.existsSync(target)) atomicWrite(target,original)
        if (!fs.readFileSync(target).equals(original)) throw new Failure('无法确认旧索引或地址备份。')
      }
      const snapshot=snapshotStore(this.index,this.boards,this.catalog)
      loadStore(structuredClone(snapshot),this.home)
      atomicWrite(this.indexPath,JSON.stringify(snapshot))
    }
    // An existing draft stays a draft when a different project is selected.
    // Only remember roots where a document was actually opened.
    this.draftRoots = new Set([this.localDraftsPath,...this.index.map(d=>d.draftRoot).filter(Boolean)])
    this.preferencePath = path.join(this.home,'default-project.json')
    this.defaultProject = null
    this.projectPath = null
    try {
      const saved = readJson(this.preferencePath,null)
      if (typeof saved?.id==='string' && saved.id && typeof saved.name==='string') {
        this.defaultProject = {id:saved.id,name:saved.name}
        if (this.validProjectPath(saved.path)) this.projectPath=saved.path
      }
    } catch { /* A damaged optional preference must not block local editing. */ }
    this.sessionModePath = path.join(this.home,'default-session-mode.json')
    this.defaultSessionMode = 'readonly'
    try {
      if (readJson(this.sessionModePath,null)==='ordinary') this.defaultSessionMode='ordinary'
    } catch { /* Missing or unreadable preferences must never relax protection. */ }
    this.opened = new Map()
  }
  setDefaultSessionMode(mode) {
    if (mode!=='readonly' && mode!=='ordinary') throw new Failure('请选择「只读」或「沿用 Codex」。')
    atomicWrite(this.sessionModePath,JSON.stringify(mode))
    this.defaultSessionMode=mode
  }
  validProjectPath(directory) {
    return typeof directory==='string' && path.isAbsolute(directory) && directory===path.resolve(directory) &&
      directory!==path.parse(directory).root && !directory.startsWith(this.home+path.sep)
  }
  setDefaultProject(project) {
    const value = project ? {id:project.id,name:project.name} : null
    let directory=null
    if (project) {
      try {
        if (!path.isAbsolute(project.path)) throw new Error()
        directory=fs.realpathSync.native(project.path)
        if (!this.validProjectPath(directory) || !fs.statSync(directory).isDirectory()) throw new Error()
      } catch { throw new Failure('无法访问默认工程的目录，请在「默认会话工程」中重新选择。') }
    }
    if (directory===this.projectPath && value?.id===this.defaultProject?.id && value?.name===this.defaultProject?.name) return
    atomicWrite(this.preferencePath,JSON.stringify(value && {...value,path:directory}))
    this.defaultProject = value
    this.projectPath = directory
  }
  get draftsPath() {
    if (!this.defaultProject) return this.localDraftsPath
    return this.projectPath && path.join(this.projectPath,'草稿箱')
  }
  isDraftRoot(folder) {
    return !!folder && (folder===this.draftsPath || this.draftRoots.has(folder))
  }
  isDraftTask(folder) {
    return this.isDraftRoot(path.dirname(folder)) && !!taskName(path.basename(folder))
  }
  // Listing the menu must not create folders, recreate a missing project
  // or follow a replacement symlink to an unrelated directory.
  draftDirectory(create=false) {
    const folder=this.draftsPath
    try {
      if (!folder || fs.realpathSync.native(path.dirname(folder))!==path.dirname(folder)) throw new Error()
      let entry=fs.lstatSync(folder,{throwIfNoEntry:false})
      if (!entry) {
        if (!create) return
        fs.mkdirSync(folder,{mode:0o700})
        entry=fs.lstatSync(folder)
      }
      if (!entry.isDirectory() || fs.realpathSync.native(folder)!==folder) throw new Error()
      return folder
    } catch {
      if (create) throw new Failure('无法打开草稿箱，请检查工程目录和「草稿箱」文件夹，或重新选择默认会话工程。')
    }
  }
  #commitStore({boards,catalog,raw}) {
    atomicWrite(this.indexPath,JSON.stringify(raw))
    this.boards=boards
    this.catalog=catalog
  }
  #writeIndex(index,options) {
    this.requireCurrentIndex()
    this.#commitStore(planStore(this,index,options))
  }
  hideCatalogFolder(folder) {
    this.#writeIndex(this.index,{catalog:{...this.catalog,folders:this.catalog.folders.map(row=>
      row.path===folder ? {...row,hidden:true} : row)}})
  }
  updateWorktreeRecords(patches,removed=new Set()) {
    const kept=this.index.filter(item=>!removed.has(item.id))
    this.#writeIndex(kept.map(item=>patches.has(item) ? {...item,...patches.get(item)} : item),{source:{cleanup:true},patches})
    this.index=kept
    for (const [item,patch] of patches) {
      Object.assign(item,patch)
      const opened=this.opened.get(item.id)
      if (opened) Object.assign(opened,patch)
      this.#summaries.delete(item)
    }
    for (const id of removed) this.opened.delete(id)
  }

  // The native Trash cannot be undone here. A reversible move commits
  // the index last. Only this transaction and startup recovery can write
  // the index while the journal is pending.
  commitFileOperation(source,patches,staged,apply,undo) {
    let journal, interrupted=false
    try {
      this.requireCurrentIndex()
      if (undo && !patches.size && !this.catalog.folders.some(row=>row.path===source.file || row.path.startsWith(source.file+path.sep))) {
        apply()
        this.onFilesChanged?.({paths:[source.file,source.target]})
        return
      }
      // The destination folder may not exist until after the move. A
      // recovered move can rediscover it, but must never inherit the source.
      for (const [item,patch] of patches) {
        if ('path' in patch) patch.worktree=undefined
        if (patch.workspace && patch.workspace.folder!==item.workspace?.folder) {
          patch.workspace={...patch.workspace,worktree:undefined}
        }
      }
      const next=()=>this.index.map(r=>patches.has(r) ? {...r,...patches.get(r)} : r).concat(staged)
      const snapshot=()=>planStore(this,next(),{source,patches})
      if (undo) {
        journal=this.#stageFileOperation(source,fs.readFileSync(this.indexPath),snapshot().raw)
        apply()
        try {
          for (const [item,patch] of patches) {
            if (patch.path) patch.worktree=identifyWorktree(path.dirname(patch.path))
            if (patch.workspace) patch.workspace=trackFolder(patch.workspace,item.workspace)
          }
          this.#commitStore(snapshot())
        }
        catch (error) {
          try {
            if (!matchesOperation(journal)) throw error
            undo()
          }
          catch {
            interrupted=true // Recovery still needs the staged records.
            throw new Failure('文件位置已改变，但关联未能保存。请重启 Forma 并在访达中确认文件位置。',500)
          }
          throw error
        }
      } else {
        const change=snapshot()
        const rollback={boards:this.boards,catalog:this.catalog,raw:snapshotStore(this.index,this.boards,this.catalog)}
        journal=this.#stageFileOperation(source,JSON.stringify(change.raw),rollback.raw)
        this.#commitStore(change)
        try { apply() }
        catch (error) {
          interrupted=true
          try {
            if (!matchesOperation(journal)) throw error
            this.#commitStore(rollback)
          } catch {
            throw new Failure('无法确认是否已移到废纸篓。请重启 Forma 并在访达中确认文件位置。',500)
          }
          interrupted=false
          throw error
        }
      }
    } catch (error) {
      if (!interrupted) this.discardStaged(staged)
      throw error
    } finally {
      if (journal && !interrupted) this.#finishFileOperation()
    }
    this.index.push(...staged)
    for (const [record,patch] of patches) {
      Object.assign(record,patch)
      const opened=this.opened.get(record.id)
      if (opened) Object.assign(opened,patch)
    }
    this.onFilesChanged?.({paths:[source.file,source.target]})
  }

  // Moves change disk first, Trash changes the index first. Persist the
  // index needed if the process stops between those two commits. Recovery
  // never moves files and never overrides a later index or replacement file.
  #stageFileOperation({file,dev,ino,target=file},expected,recovery) {
    if (fs.existsSync(this.fileOperationPath)) throw new Failure('上次文件操作未完成，请重启 Forma。',409)
    const entry=fs.lstatSync(file,{bigint:true})
    if (entry.dev!==dev || entry.ino!==ino || fs.realpathSync.native(file)!==file) {
      throw new Failure('文件位置已变化，请重新选择。',409)
    }
    const identity=[dev,ino,entry.birthtimeNs].join('/')
    const journal={identity,file:target,expected:diskVersion(expected),recovery}
    atomicWrite(this.fileOperationPath,JSON.stringify(journal))
    this.fileOperationPending=file
    return journal
  }

  // A failed rollback leaves the live index stale until service restart.
  // Do not let an unrelated open or selection invalidate the recovery plan.
  requireCurrentIndex(file) {
    const pending=this.fileOperationPending
    if (pending && (!file || file===pending || file.startsWith(pending+path.sep))) {
      throw new Failure('上次文件操作未完成，请重启 Forma。',409)
    }
  }

  #finishFileOperation() {
    this.fileOperationPending=false
    // A leftover completed operation is harmless on restart.
    try { fs.unlinkSync(this.fileOperationPath) } catch {}
  }

  #recoverFileOperation() {
    const pending=readJson(this.fileOperationPath,null)
    if (!pending) return
    const {expected,recovery}=pending
    if (diskVersion(fs.readFileSync(this.indexPath))===expected && matchesOperation(pending) && (Array.isArray(recovery) || recovery?.version===2)) {
      atomicWrite(this.indexPath,JSON.stringify(recovery))
    }
    this.#finishFileOperation()
  }

  // The document index also changes when a tab reloads. Only explicit opens
  // determine which bound task (and its current chat) the menu should use.
  folderOwners() {
    const owners=new Map()
    // Older bindings may predate openOrder. Prefer them to an offline draft
    // in the same folder that has never had a conversation.
    const priority=item=>item.workspace.openOrder ?? (item.ordinaryThreadId || item.ordinaryThreadIds?.length || item.threadIds?.length ? 0 : -1)
    for (const item of this.index) {
      const w=item.workspace
      if (!w || w.single || this.isDraftRoot(w.folder)) continue
      const previous=owners.get(w.folder)
      if (!previous || priority(item)>priority(previous)) owners.set(w.folder,item)
    }
    return owners
  }
  draftList(files) {
    // The inbox contains one row per task, plus pre-folder Markdown drafts.
    // Never descend into an attachment directory or follow a directory link.
    const order=new Map(files.map((f,i)=>[f.path,i]))
    const known=new Map(files.map(f=>[f.path,f]))
    const owners=this.folderOwners(), paths=new Map(files.map(f=>[f.id,f.path]))
    const drafts=[]
    const add=(file,folder)=>{
      const record=known.get(file)
      drafts.push({id:record?.id ?? '',name:path.basename(file),path:file,folder})
    }
    const root=this.draftDirectory()
    if (!root) return drafts
    let entries
    try { entries=fs.readdirSync(root,{withFileTypes:true}) }
    catch (e) { if (['ENOENT','EACCES','EPERM','ENOTDIR'].includes(e.code)) return drafts; throw e }
    for (const entry of entries) {
      const dir=path.join(root,entry.name)
      if (entry.name.startsWith('.')) continue
      if (entry.isFile() && markdown.test(entry.name)) { add(dir); continue }
      if (!entry.isDirectory() || !this.isDraftTask(dir)) continue
      // In the common case the selected file is known. Avoid listing every
      // task's contents on each menu refresh.
      let children
      try {
        const last=paths.get(owners.get(dir)?.workspace.activeId)
        if (last && containsDirectory(dir,path.dirname(last)) && fs.lstatSync(last,{throwIfNoEntry:false})?.isFile() &&
            fs.realpathSync.native(last)===last) {
          add(last,entry.name)
          continue
        }
        children=fs.readdirSync(dir,{withFileTypes:true})
      }
      catch (e) { if (['ENOENT','EACCES','EPERM','ENOTDIR'].includes(e.code)) continue; throw e }
      const docs=children.filter(f=>f.isFile() && !f.name.startsWith('.') && markdown.test(f.name))
        .map(f=>path.join(dir,f.name))
      if (!docs.length) continue
      add(docs.sort((a,b)=>(order.get(a) ?? Infinity)-(order.get(b) ?? Infinity) ||
        a.localeCompare(b,'zh-CN',{numeric:true}))[0],entry.name)
    }
    return drafts.sort((a,b)=>(order.get(a.path) ?? Infinity)-(order.get(b.path) ?? Infinity))
  }
  list() {
    const files = this.index.filter(it=>it.path)
    const drafts = this.draftList(files)
    return {draftsPath:this.draftsPath,drafts,recent:files.filter(it=>fs.existsSync(it.path)).slice(0,15),
      defaultProject:this.defaultProject,defaultSessionMode:this.defaultSessionMode}
  }
  // Rank other bindings without opening their files or working copies.
  sessionOrder(info) {
    if (this.cleanupBlocked.has(info.id)) return []
    if (info.threadIds?.length===1) return info.threadIds
    const data=this.opened.get(info.id)?.data ?? readJson(path.join(this.home,'Records',info.id+'.json'),null)
    if (data?.detached) return data.sessions.map(s=>s.id)
    if (!data?.current) return []
    return [data.current,...data.sessions.map(s=>s.id).filter(id=>id!==data.current)]
  }
  // File operations need every selection, including inactive sidebars.
  // The foreground one already appears in the native menu projection.
  get fileIndex() {
    const primary=new Set(this.index.map(row=>row.threadIds?.[0]))
    return this.index.concat([...this.boards.values()].filter(board=>!primary.has(board.threadId)))
  }
  workbench(threadId) {
    const board=this.boards.get(threadId)
    if (!board) return
    const record=this.index.find(item=>item.id===board.recordId)
    if (!record || this.cleanupBlocked.has(record.id) || !record.threadIds?.includes(threadId)) {
      throw new Failure('工作台关联已变化，请重新确认。',409)
    }
    return board
  }
  // The content record can still hold historical Codex credentials. Never
  // use its menu selection for a request targeting a particular thread.
  editorOwner(record,threadId) {
    const library=this
    return {
      id:record.id,boardThread:threadId,original:record,
      get workspace() {
        const board=library.workbench(threadId)
        if (board?.recordId!==record.id) throw new Failure('工作台已解绑。',410)
        return board.workspace
      },
      get path(){return record.path},
      get data(){return record.data},
      publish(doc){record.publish(doc,threadId)},
      persist(){record.persist()}
    }
  }
  ordinaryOwner(threadId) {
    const board=this.workbench(threadId)
    if (board?.kind==='ordinary') return this.index.find(item=>item.id===board.recordId)
  }
  managedBinding(threadId) {
    const board=this.workbench(threadId)
    if (board?.kind==='readonly') return board.recordId
  }
  // Resolve a previously saved binding without opening the document, updating
  // its recent order, publishing a working copy or acquiring a Codex writer.
  managedTask(threadId) {
    const id=this.managedBinding(threadId)
    if (!id) return
    const task=this.index.find(entry=>entry.id===id)
    const data=readJson(path.join(this.home,'Records',id+'.json'),null)
    const binding=data?.sessions?.find(s=>s.id===threadId && s.kind!=='ordinary')
    if (!binding) {
      throw new Failure('会话关联已变化，无法读取任务文件。',409)
    }
    if (binding.archived) throw new Failure('会话已归档，请先取消归档。',409)
    return {...task,workspace:this.workbench(threadId).workspace,copyId:binding.copyId}
  }
  managedPending(threadId,version) {
    const owner=this.managedTask(threadId)
    const w=owner?.workspace
    const id=w ? w.activeId : owner?.id
    if (!id || w?.closed || (w && !w.members.includes(id))) conflict()
    const copy=fs.readFileSync(path.join(this.home,'Sessions',copyKey(owner.copyId,owner.id),'current.md'),'utf8')
    if (!copy.startsWith('VERSION '+version+'\n') &&
        !(copy===sharedCopyNotice && this.index.some(d=>d.id===id && d.path && revision(id,readFile(d.path,{rejectLinks:true}).text)===version))) conflict()
    const record=readJson(path.join(this.home,'Records',id+'.json'),null)
    const sources=new Map(record?.sources)
    const text=sources.get(version)
    if (text===undefined || revision(id,text)!==version) conflict()
    return {version,pendingEdits:ownEdits(record.pending,sources,text,threadId)}
  }
  // A first open needs a stable sidebar address and a conversation owner,
  // but grants no folder access and has no Markdown file or draft task.
  startConversation(threadId) {
    this.requireCurrentIndex()
    const workspace={folder:this.localDraftsPath,single:true,activeId:null,members:[]}
    const task={id:randomUUID(),ordinaryThreadId:threadId,threadIds:[threadId],workspace}
    try {
      const owner=this.record(task)
      owner.attach(threadId)
      this.select(owner,workspace,[task])
      return owner
    } catch (error) {
      this.discardStaged([task])
      throw error
    }
  }
  ordinaryDocument(threadId,{opening,named}) {
    const known=this.ordinaryOwner(threadId)
    if (!known) throw new Failure('请先在当前会话中打开 Forma 工作台。',404)
    // Missing drafts must not be silently replaced with a new blank document.
    const doc=opening ? this.sessionOwner(known.id,named,threadId) : this.opened.get(known.id) ?? this.sessionOwner(known.id,false,threadId)
    if (!doc.data.sessions.some(s=>s.id===threadId && s.kind==='ordinary')) {
      throw new Failure('无法核对当前任务的会话关联。')
    }
    return doc
  }
  reserveDocument(file,staged,draft=false) {
    this.requireCurrentIndex()
    const fd=fs.openSync(file,'wx',0o600)
    try {
      if (staged) staged.created={file,stat:fs.fstatSync(fd),draft}
    } finally { fs.closeSync(fd) }
  }
  createDraftFile(requestedName,staged) {
    // Reserve the directory first. Even an empty previous task must never
    // receive a new session, suggestions or material library by accident.
    this.requireCurrentIndex()
    const root=this.draftDirectory(true)
    const used=new Set()
    for (const item of this.index) {
      if (item.workspace) used.add(item.workspace.folder)
      if (!item.path) continue
      const {dir,name}=path.parse(item.path)
      used.add(dir===root ? path.join(dir,name) : dir)
    }
    for (const entry of fs.readdirSync(root,{withFileTypes:true})) {
      if (entry.isFile() && markdown.test(entry.name)) used.add(path.join(root,path.parse(entry.name).name))
    }
    if (requestedName!==undefined && (typeof requestedName!=='string' || !markdown.test(requestedName) ||
        !taskName(path.parse(requestedName).name) || !requestedName.isWellFormed() ||
        path.basename(requestedName)!==requestedName || Buffer.byteLength(requestedName)>255)) {
      throw new Failure('请使用有效的草稿名称。')
    }
    for (let n=1;;n++) {
      const name=requestedName || '未命名'+(n===1?'':' '+n)+'.md'
      const folder=path.join(root,path.parse(name).name)
      if (!used.has(folder)) {
        try {
          fs.mkdirSync(folder,{mode:0o700})
          const file=path.join(folder,name)
          try { this.reserveDocument(file,staged,true) }
          catch (error) {
            // Remove only the empty directory we just created.
            try { fs.rmdirSync(folder) } catch {}
            throw error
          }
          return file
        } catch (e) { if (e.code!=='EEXIST') throw e }
      }
      if (requestedName) throw new Failure('草稿箱中已有同名任务，请换个名称。',409)
    }
  }
  newDocument(ordinaryThreadId) {
    const staged=[]
    try {
      const doc=this.open({path:this.createDraftFile(undefined,staged),staged},ordinaryThreadId)
      // An offline draft may get its first chat only after a restart.
      if (!ordinaryThreadId && this.defaultProject) {
        doc.data.initialProjectId=this.defaultProject.id
        doc.persist()
      }
      this.select(doc,{folder:path.dirname(doc.path),activeId:doc.id,members:[doc.id]},staged,doc.id)
      return doc
    } catch (error) {
      this.discardStaged(staged)
      throw error
    }
  }
  // Polls and late replies share the same summary. Keep revision IDs, never
  // the siblings' Markdown. Once opened, the live document is authoritative.
  #summaries=new WeakMap()
  #unopened(info) {
    if (!this.#summaries.has(info)) {
      const data=readJson(path.join(this.home,'Records',info.id+'.json'),null)
      if (!data) return
      this.#summaries.set(info,{count:data.pending.length,parts:data.decisionParts,lastOrdinary:data.lastOrdinary,
        revisions:data.sources?.map(([key])=>key)})
    }
    return this.#summaries.get(info)
  }
  decisionParts(info) {
    const opened=this.opened.get(info.id)
    return (opened ? opened.data.decisionParts : this.#unopened(info)?.parts) ?? []
  }
  pendingCount(info) {
    const opened=this.opened.get(info.id)
    return opened ? opened.data.pending.length : this.#unopened(info)?.count ?? 0
  }
  recordForRevision(info,key) {
    const opened=this.opened.get(info.id)
    if (!opened && !this.#unopened(info)?.revisions?.includes(key)) return
    const doc=opened ?? this.record(info)
    if (!doc.sources.has(key)) return
    // Restored records have saved bases but no current text until first sync.
    if (!doc.synced) doc.sync(readFile(doc.path,{rejectLinks:true}))
    return doc
  }
  // A document that originally hosted a session can outlive that binding.
  // Reopening it must neither move that session back nor duplicate the file.
  independentTask(doc,{folderBound=false}={}) {
    const folder=path.dirname(doc.path)
    return this.independentWorkspace({folder,activeId:doc.id,members:[doc.id],
      single:!folderBound && !this.isDraftRoot(folder) && !this.isDraftTask(folder)})
  }
  independentWorkspace(binding) {
    this.requireCurrentIndex()
    const task={id:randomUUID(),threadIds:[],workspace:trackFolder(binding)}
    const updated=[task,...this.index]
    this.#writeIndex(updated)
    this.index=updated
    return this.record(task)
  }
  // Retain the original session directory and identity even if the first
  // document was removed after the user switched to another file.
  sessionOwner(id,named=false,threadId) {
    const info=this.index.find(item=>item.id===id)
    // The caller may be replacing a missing selection. Resolve the task
    // independently and check the requested file instead of reopening it.
    if (named && info) return this.record(info)
    const binding=threadId ? this.workbench(threadId)?.workspace : info?.workspace
    if (!binding || binding.activeId===id) return this.open({docId:id,background:true})
    return this.record(info)
  }
  record(doc) {
    if (this.cleanupBlocked.has(doc.id)) throw new Failure('此文档的旧关联尚未清理，请检查 Forma 本地数据权限。',503)
    if (this.opened.has(doc.id)) return this.opened.get(doc.id)
    const opened=new Document(this,doc,session=>{
      // A new ordinary draft has no index entry until open publishes it.
      if (!this.index.includes(doc)) {
        this.requireCurrentIndex()
        const previous=opened.data
        opened.data=withCurrent(previous,session)
        try { opened.persist() }
        catch (error) { opened.data=previous; throw error }
      } else if (opened.data.sessions.includes(session)) {
        this.activateSession(opened,{session})
      } else {
        this.bindSession(opened,session)
      }
    })
    this.opened.set(doc.id,opened)
    return opened
  }
  // Commit a transfer with one index replacement. Never expose a detached
  // intermediate state to an open workbench or lose an index entry's identity.
  #saveBindings(changes,additions=[]) {
    this.requireCurrentIndex()
    const records=additions.length ? this.index.concat(additions) : this.index
    const updates=new Map()
    for (const {task,data,workspace} of changes) {
      const info=records.find(item=>item.id===task.id)
      if (!info || this.opened.get(task.id)!==task || updates.has(info)) {
        throw new Failure('任务已变化，请重新选择会话。',409)
      }
      const ids=data.sessions.filter(s=>s.kind==='ordinary').map(s=>s.id)
      const bindings={threadIds:data.sessions.map(s=>s.id)}
      const selected=this.boards.get(bindings.threadIds[0])
      if (selected?.recordId===task.id) bindings.workspace=selected.workspace
      if (workspace) bindings.workspace=trackFolder(selected?.recordId===task.id && selected.workspace!==info.workspace
        ? {...selected.workspace,openOrder:workspace.openOrder} : workspace,info.workspace)
      if (ids.length) {
        bindings.ordinaryThreadId=ids[0]
        // Switching to a managed chat must not add a second routing
        // field to a legacy single-chat record.
        if (ids.length!==1 || info.ordinaryThreadId!==ids[0] || info.ordinaryThreadIds) {
          bindings.ordinaryThreadIds=ids
        }
      }
      const apply=item=>{
        delete item.ordinaryThreadId
        delete item.ordinaryThreadIds
        return Object.assign(item,bindings)
      }
      updates.set(info,{task,data,apply})
    }
    const index=records.map(item=>updates.get(item)?.apply({...item}) ?? item)
    const written=[]
    try {
      for (const {task,data} of changes) {
        const existed=fs.existsSync(task.metadata)
        atomicWrite(task.metadata,JSON.stringify(data))
        written.push({task,existed})
      }
      this.#writeIndex(index)
    } catch (error) {
      const errors=[error]
      for (const {task,existed} of written.reverse()) {
        try {
          if (existed) atomicWrite(task.metadata,JSON.stringify(task.data))
          else fs.unlinkSync(task.metadata)
        } catch (cause) { errors.push(cause) }
      }
      if (errors.length>1) throw new AggregateError(errors,'未能恢复原会话关联，请检查本地存储。')
      throw error
    }
    this.index=records
    for (const [info,{task,data,apply}] of updates) {
      task.data=data
      apply(task)
      apply(info)
    }
  }
  activateSession(task,verified,workspace) {
    this.#saveBindings([{task,data:withVerifiedCurrent(task.data,verified),workspace}])
  }
  bindSession(task,session,{previousTask,workspace,replacement}={}) {
    const id=session?.id
    if (typeof id!=='string' || !id) throw new Failure('会话编号无效。')
    const owner=this.ordinaryOwner(id)
    if (task.data.sessions.some(s=>s.id===id) || this.managedBinding(id) || owner?.id!==previousTask?.id) {
      throw new Failure('此会话已绑定任务，请重新选择。',409)
    }
    if (previousTask && (session.kind!=='ordinary' || previousTask===task ||
        !previousTask.data.sessions.some(s=>s.id===id && s.kind==='ordinary') ||
        this.index.some(item=>item!==owner && item.threadIds?.includes(id)))) {
      throw new Failure('无法核对原任务的会话关联，请重新选择。',409)
    }
    const data=withCurrent(task.data,session)
    if (data.unlinkedReadonly) {
      data.unlinkedReadonly=data.unlinkedReadonly.filter(s=>s.id!==id)
      if (!data.unlinkedReadonly.length) delete data.unlinkedReadonly
    }
    const changes=[{task,data,workspace}]
    if (previousTask) changes.push({task:previousTask,data:this.#withoutSession(previousTask,id,replacement)})
    this.#saveBindings(changes)
  }
  #withoutSession(task,threadId,replacement) {
    const session=task.data.sessions.find(s=>s.id===threadId)
    if (!session || (session.kind==='ordinary')!==(this.ordinaryOwner(threadId)?.id===task.id)) {
      throw new Failure('此会话已不在当前任务中，请重新确认。',409)
    }
    const data={...task.data,sessions:task.data.sessions.filter(s=>s.id!==threadId)}
    if (data.current===threadId) {
      data.current=null
      data.detached=true
    }
    if (session.kind!=='ordinary') {
      // This identity can be checked again only for this task. Keep turn
      // IDs for deduplication, never the conversation or a routing entry.
      const {id,createdAt,project,projectTag,desktop,seen,copyId}=session
      data.unlinkedReadonly=[{id,createdAt,project,projectTag,desktop,seen,copyId},...(data.unlinkedReadonly ?? [])]
    }
    if (!replacement) return data
    if (task.data.current!==threadId) throw new Failure('会话已变化，请重新选择。',409)
    return withVerifiedCurrent(data,replacement)
  }
  unbind(task,threadId,replacement,workspace) {
    this.#saveBindings([{task,data:this.#withoutSession(task,threadId,replacement),workspace}])
  }
  select(owner,workspace,additions=[],foregroundId) {
    this.requireCurrentIndex()
    // Publish the selected record, its recency and task membership together.
    const next=this.index.concat(additions)
    const info=next.find(d=>d.id===(owner.recordId ?? owner.id))
    if (!info) throw new Failure('任务已变化，请重新选择。',409)
    const threadId=owner.boardThread ?? owner.threadId
    if (threadId && this.workbench(threadId)?.recordId!==info.id) throw new Failure('工作台关联已变化。',409)
    const primary=!threadId || threadId===info.threadIds[0]
    workspace=trackFolder(workspace,owner.workspace)
    if (foregroundId) {
      const index=next.findIndex(d=>d.id===foregroundId)
      if (index>0) next.unshift(...next.splice(index,1))
    }
    const roots=changedMemberRoots(owner.workspace,workspace)
    this.#writeIndex(next.map(d=>primary && d===info ? {...d,workspace} : d),{threadId:threadId ?? info.threadIds?.[0],workspace})
    const focused=this.boards.get(info.threadIds?.[0])?.workspace ?? workspace
    info.workspace=focused
    const opened=this.opened.get(info.id)
    if (opened) opened.workspace=focused
    if (!threadId) owner.workspace=focused
    this.index=next
    if (roots.length || additions.created) this.onFilesChanged?.({roots,paths:additions.created && [additions.created.file]})
  }
  discardStaged(staged) {
    // Never undo someone else's edit, replacement or directory change.
    if (staged.created) {
      const {file,stat,draft}=staged.created
      const now=fs.lstatSync(file,{throwIfNoEntry:false})
      if (now?.isFile() && now.nlink===1 && !now.size && now.dev===stat.dev && now.ino===stat.ino &&
          now.ctimeMs===stat.ctimeMs && fs.realpathSync.native(file)===file) {
        fs.unlinkSync(file)
        if (draft) {
          try { fs.rmdirSync(path.dirname(file)) } catch { /* the folder may now contain other files */ }
        }
      }
    }
    // Only fresh IDs that were never published in the library are staged.
    // Initialising a record can fail before any one of its files is written.
    for (const {id} of staged) {
      this.opened.delete(id)
      const dir=path.join(this.home,'Sessions',id)
      for (const file of [path.join(this.home,'Records',id+'.json'),path.join(dir,'AGENTS.md'),path.join(dir,'current.md')]) {
        try { fs.unlinkSync(file) } catch (e) { if (e.code!=='ENOENT') throw e }
      }
      try { fs.rmdirSync(dir) } catch (e) { if (e.code!=='ENOENT') throw e }
    }
  }
  open({docId,path:filename,staged,background},ordinaryThreadId) {
    this.requireCurrentIndex()
    if (docId) {
      filename = this.index.find(it=>it.id===docId)?.path
      if (!filename) throw new Failure('无法找到这份文档。')
    }
    if (typeof filename!=='string'||!path.isAbsolute(filename)||!/\.(md|markdown)$/i.test(filename)) {
      throw new Failure('请选择 .md 或 .markdown 文件。')
    }
    let file
    try { file = fs.realpathSync.native(filename) } catch { throw new Failure('找不到文档，请重新选择文件。') }
    if (docId && file!==filename) throw new Failure('文档位置已变化，请重新选择原文件。')
    if (!/\.(md|markdown)$/i.test(file) || file.startsWith(path.join(this.home,'Sessions')+path.sep)) {
      throw new Failure('请选择原始 Markdown 文档。')
    }
    const doc = this.index.find(it=>it.path===file) ?? {id:randomUUID(),name:path.basename(file),path:file,ordinaryThreadId}
    const source = readFile(file)
    const dir=path.dirname(file)
    if (doc.worktree===undefined) doc.worktree=identifyWorktree(dir)
    if (this.projectPath && (dir===this.draftsPath || path.dirname(dir)===this.draftsPath)) {
      doc.draftRoot=this.draftsPath
      this.draftRoots.add(doc.draftRoot)
    }
    if (staged && !this.index.includes(doc)) staged.push(doc)
    const opened = this.record(doc)
    opened.worktree=doc.worktree
    opened.sync(source)
    if (ordinaryThreadId) opened.attach(ordinaryThreadId)
    doc.threadIds=opened.data.sessions.map(s=>s.id)
    // A restored page can read an existing file without moving it to the
    // front of Recents. New staged members are published together by select().
    if (staged || background && docId) return opened
    const next=[doc,...this.index.filter(it=>it.id!==doc.id)]
    this.#writeIndex(next)
    this.index=next
    return opened
  }
}

const sharedCopyNotice='此旧版工作副本关联多条会话，当前文档不同。请用 Forma 技能的 scripts/forma read 读取本会话的正文和版本。\n'

function copyKey(id,fallback) {
  if (!id) return fallback
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Failure('无法核对工作副本目录。',409)
  return id
}

class Document {
  #library
  #lastIdentity
  constructor(library, info, onAttach) {
    this.#library=library
    const {home}=library
    Object.assign(this,info)
    this.onAttach=onAttach
    this.metadata = path.join(home,'Records',this.id+'.json')
    this.cwd = path.join(home,'Sessions',this.id)
    fs.mkdirSync(this.cwd,{recursive:true,mode:0o700})
    this.data = readJson(this.metadata,{current:null,sessions:[],pending:[],sources:[]})
    this.sources = new Map(this.data.sources)
    this.synced = null
    this.notice = ''
    atomicWrite(path.join(this.cwd,'AGENTS.md'),instructions+'\n')
  }
  persist() {
    const pending = new Set(this.data.pending.map(c=>c.key))
    // Store only bases for outstanding proposals plus the current snapshot.
    // A short in-memory buffer tolerates edits during an in-flight turn.
    const sources = [...this.sources].filter(([key])=>key===this.synced || pending.has(key))
    atomicWrite(this.metadata,JSON.stringify({...this.data,sources}))
    this.data.sources=sources
    let budget = 12 * 1024 * 1024, count = 0
    for (const [key,value] of [...this.sources].reverse()) {
      if (pending.has(key) || key===this.synced) continue
      budget -= Buffer.byteLength(value)
      if (++count>48 || budget<0) this.sources.delete(key)
    }
  }
  directoryFor(session) {
    return path.join(this.#library.home,'Sessions',copyKey(session?.copyId,this.id))
  }
  prepareReader(doc) {
    // A second reader must never be told to read another editor's copy.
    const readers=[...this.data.sessions,...this.data.unlinkedReadonly ?? []]
    const copyId=readers.some(s=>s.kind!=='ordinary' && !s.copyId) ? randomUUID() : undefined
    const cwd=this.directoryFor({copyId})
    if (copyId) {
      fs.mkdirSync(cwd,{mode:0o700})
      atomicWrite(path.join(cwd,'AGENTS.md'),instructions+'\n')
      atomicWrite(path.join(cwd,'current.md'),snapshot(doc.id,doc.sources.get(doc.synced)))
    } else this.publish(doc)
    return {cwd,copyId}
  }
  publish(doc,threadId) {
    const target=threadId && this.data.sessions.find(s=>s.id===threadId)
    const readers=this.data.sessions.filter(s=>s.kind!=='ordinary' && !s.copyId)
    if (target?.kind==='ordinary' && readers.length) return
    if (!target && readers.length && !readers.some(s=>s.id===this.data.current)) return
    // Old readers can have an immutable, shared Codex cwd. Never expose
    // one reader's selection as another's. Both can still read via Skill.
    if (readers.length>1 && !target?.copyId) {
      const same=readers.every(s=>s.id===threadId || this.#library.workbench(s.id)?.workspace.activeId===doc.id)
      if (!same) {
        if (this.published!=='shared') atomicWrite(path.join(this.cwd,'current.md'),sharedCopyNotice)
        this.published='shared'
        return
      }
    }
    const cwd=this.directoryFor(target)
    if (cwd===this.cwd && this.published===doc.synced) return
    if (target?.copyId && this.#copies.get(cwd)===doc.synced) return
    atomicWrite(path.join(cwd,'current.md'),snapshot(doc.id,doc.sources.get(doc.synced)))
    if (cwd===this.cwd) this.published=doc.synced
    else this.#copies.set(cwd,doc.synced)
  }
  #copies=new Map()
  sync(source) {
    this.#library.requireCurrentIndex(this.path)
    source ??= readFile(this.path)
    // An existing tab can observe a different checkout without reopening
    // the file. Recheck on replacement, even when its bytes are identical.
    if (this.worktree && this.#lastIdentity!==source.identity &&
        observedTree(this.worktree,path.dirname(this.path))===null) {
      const item=this.#library.index.find(item=>item.id===this.id)
      if (item) this.#library.updateWorktreeRecords(new Map([[item,{worktree:null}]]))
      else this.worktree=null
    }
    this.#lastIdentity=source.identity
    const previous=this.synced, accepting=this.data.accepting
    // Every poll still checks the original bytes. When the normalized text
    // matches, reuse its revision and the same string as the review base.
    if (this.sources.get(previous)!==source.text || accepting) {
      const key=revision(this.id,source.text)
      const known=this.sources.delete(key)
      this.sources.set(key,source.text)
      this.synced = key
      // A restart can land on either side of the Markdown rename. Complete
      // only the record for our exact file, never replay the text change.
      delete this.data.accepting
      try {
        if (accepting && accepting.version===source.version && accepting.identity===source.identity) {
          this.#recordAcceptance(accepting)
        } else this.persist()
      } catch (error) {
        this.synced=previous
        if (!known) this.sources.delete(key)
        if (accepting) this.data.accepting=accepting
        throw error
      }
    }
    if (!this.data.sessions.length && (!this.workspace || this.workspace.activeId===this.id)) this.publish(this)
    return source
  }
  state(source) {
    const {version}=this.sync(source)
    const text=this.sources.get(this.synced)
    return {id:this.id,name:this.name,text,version,notice:this.notice,
      suggestions:reviewItems(this.data.pending,this.sources,text)}
  }
  save({text,version},acceptedIds) {
    this.#library.requireCurrentIndex(this.path)
    if (typeof text!=='string' || text.includes('\0') || !text.isWellFormed()) throw new Failure('正文包含无法保存的字符。')
    const source = readFile(this.path)
    if (this.data.accepting) this.sync(source)
    if (source.version!==version) conflict()
    if (text===source.text) {
      if (acceptedIds) this.#recordAcceptance({ids:acceptedIds,previous:this.synced})
      return version
    }
    if (!(source.mode & 0o222)) throw new Failure('原文档为只读，无法保存。',403)
    const body=documentBody(text,source)
    if (Buffer.byteLength(body)>MAX_BYTES) throw new Failure('文档超过了当前支持的 8 MB。',413)
    const expected=diskVersion(body)
    let identity
    atomicWrite(this.path,body,source.mode,tmp=>{
      if (acceptedIds) {
        // Stage the user's choice before replacing the file. The old pending
        // list stays authoritative until sync verifies the replacement.
        identity=fileIdentity(fs.lstatSync(tmp))
        this.data.accepting={ids:acceptedIds,previous:this.synced,version:expected,identity}
        try { this.persist() }
        catch (error) { delete this.data.accepting; throw error }
      }
      if (readFile(this.path).version!==version) conflict()
    })
    this.#library.onFilesChanged?.({paths:[this.path]})
    let written
    try { written=this.sync() }
    catch (error) {
      if (acceptedIds) throw new AcceptanceInterrupted()
      throw error
    }
    if (written.version!==expected || acceptedIds && written.identity!==identity) conflict()
    return expected
  }
  // Refreshing a page must not select the chat or reorder its siblings.
  rememberArchive(session,archived) {
    if (!this.data.sessions.includes(session)) throw new Failure('会话已变化，请重新选择。',409)
    if (!!session.archived===archived) return
    const sessions=this.data.sessions.map(s=>s===session ? {...s,archived} : s)
    atomicWrite(this.metadata,JSON.stringify({...this.data,sessions}))
    session.archived=archived
  }
  rememberProject(session,project) {
    if (!project) return
    if (!this.data.sessions.includes(session) || !session.project || session.project.id!==project.id) {
      throw new Failure('会话已变化，请重新选择。',409)
    }
    const updated={...session,project,desktop:undefined}
    const sessions=this.data.sessions.map(s=>s===session ? updated : s)
    atomicWrite(this.metadata,JSON.stringify({...this.data,sessions}))
    Object.assign(session,updated)
  }
  attach(threadId,project) {
    const previous=this.data
    const known=previous.sessions.find(s=>s.id===threadId)
    const session=known ?? {id:threadId,createdAt:Date.now(),seen:[]}
    if (!known && isOrdinary(this,threadId)) session.kind='ordinary'
    if (!known && project) session.project={id:project.id,path:project.path}
    this.onAttach(session)
  }
  pendingEdits(author) {
    return ownEdits(this.data.pending,this.sources,this.sources.get(this.synced),author)
  }
  resume(version,edit,author) {
    if (version!==this.synced || !author || typeof edit.pendingId!=='string') conflict()
    const old=this.data.pending.find(c=>c.id===edit.pendingId && c.author===author)
    return {key:version,...continueEdit(old,this.sources.get(old?.key),this.sources.get(version),edit)}
  }
  prepareSuggestions(version,edits,author) {
    if (!Array.isArray(edits) || !edits.length || edits.length>100) throw new Failure('请提交 1 至 100 条建议。')
    let items
    try {
      items=proposals(edits.map(e=>e?.pendingId!==undefined ? this.resume(version,e,author) :
        {key:version,before:e?.before,after:e?.after}),this.sources,randomUUID())
    } catch(e) { throw new Failure(e.message) }
    const bytes=items.reduce((n,edit)=>n+Buffer.byteLength(edit.after)-Buffer.byteLength(edit.before),
      Buffer.byteLength(this.sources.get(version)))
    if (bytes>MAX_BYTES) throw new Failure('建议合并后文档超过 8 MB。',413)
    return items
  }
  suggest(version,edits,author) {
    return this.submitSuggestions(this.prepareSuggestions(version,edits,author),author)
  }
  replacePending(replacements,accepted=[],previous) {
    // Persist a single new record. Other decisions made during generation win.
    const {pending,sources,specOrigins,decisionParts}=this.data
    if (accepted.length) this.data.specOrigins=rememberOrigins(specOrigins,accepted)
    this.data.pending=pending.map(s=>replacements.has(s.id) ? replacements.get(s.id) : s).filter(Boolean)
    if (accepted.length && (decisionParts?.length || accepted.some(s=>s.indexTarget) || this.data.pending.some(s=>s.indexTarget))) {
      Object.assign(this.data,indexProgress(decisionParts,this.data.pending,accepted,previous,this.synced))
    }
    try { this.persist() }
    catch(error) {
      Object.assign(this.data,{pending,sources,specOrigins,decisionParts})
      throw error
    }
  }
  #recordAcceptance({ids,previous}) {
    const removed=new Map(ids.map(id=>[id,null]))
    const accepted=this.data.pending.filter(item=>removed.has(item.id) && item.spec)
    this.replacePending(removed,accepted,previous)
  }
  submitSuggestions(items,author,legacy) {
    if (this.data.accepting) this.sync()
    const previous=this.data.pending,notice=this.notice
    let initial=previous
    // Older releases had no author field. Never guess from the active chat
    // or timestamps. Only adopt an exact ordered replay of the original group.
    if (legacy) {
      const [item]=items
      const {legacyVersion=item.key,legacyBefore=item.before,legacyAfters}=legacy
      const group=previous.filter(c=>!c.author && c.key===legacyVersion && c.before===legacyBefore)
      if (!author || items.length!==1 || item.key!==this.synced || !Array.isArray(legacyAfters) || !group.length ||
          group.length!==legacyAfters.length || group.some((c,i)=>c.after!==legacyAfters[i])) {
        throw new Failure('历史建议与提交记录不一致，请保留原建议并重新核对。',409)
      }
      initial=previous.filter(c=>!group.includes(c))
      if (legacyVersion===item.key && legacyBefore===item.before && item.after===group.at(-1).after) {
        Object.assign(item,group.at(-1))
      }
    }
    const {pending,added}=queueEdits(initial,items,this.sources,this.sources.get(this.synced),author)
    this.data.pending=pending
    this.notice=''
    try { this.persist() }
    catch(e) { this.data.pending=previous; this.notice=notice; throw e }
    return added
  }
  collect(threadId,turns,resolve=()=>this,collectBatch) {
    const thread = this.data.sessions.find(s=>s.id===threadId)
    if (!thread) return
    const seen = new Set(thread.seen)
    let changed = false
    for (const turn of turns) {
      if (!turn.id || seen.has(turn.id)) continue
      changed = true
      seen.add(turn.id)
      try {
        if (collectBatch?.(turn)) continue
        // A late reply belongs to the working copy that produced its
        // revision, even when a different file is now selected.
        let target
        const items = decode(turn.text,{get:key=>{
          target ??= resolve(key)
          return target?.sources.get(key)
        }},turn.id,(key,edit)=>{
          target ??= resolve(key)
          if (!target) conflict()
          return target.resume(key,edit,threadId)
        })
        if (items.length) {
          if (turn.request) for (const item of items) item.request=turn.request.slice(0,4096)
          target.submitSuggestions(items,threadId)
        }
      } catch (e) { this.notice = e.message }
    }
    if (changed) { thread.seen = [...seen]; this.persist() }
  }
  decide({ids,decision,version,confirmConflict}) {
    const state=this.state()
    const {chosen,latest}=reviewSelection(state,{ids,decision,version})
    if (decision==='accept') {
      let result
      try { result = merge(state.text,chosen,confirmConflict===true) }
      catch(e) { throw new Failure(e.message,409) }
      return this.save({text:result,version},ids)
    }
    const removed=new Map(ids.map(id=>[id,null]))
    for (const id of latest) removed.delete(id)
    this.replacePending(removed)
  }
}
