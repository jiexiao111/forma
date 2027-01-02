import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, relative } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Failure, isOrdinary } from './library.mjs'
import { ProjectCancelled } from './project-choice.mjs'
import { canRenameFolder } from './rename.mjs'
import { containsDirectory } from './task-directories.mjs'

export function taskFolders(library) {
  const owners=library.folderOwners()
  // Historic locations participate in the picker only. They are not live
  // connections, cannot receive comments and never grant Skill access.
  for (const board of library.boards.values()) {
    const w=board.workspace
    if (!w.single && !w.closed && !library.isDraftRoot(w.folder) && !owners.has(w.folder)) owners.set(w.folder,board)
    for (const saved of w.history ?? []) if (!owners.has(saved.folder)) {
      owners.set(saved.folder,{savedBy:board,workspace:saved})
    }
  }
  // Several chats can point at one folder. Use the latest explicit open
  // across all of them, without changing which chat owns the folder.
  const activity=new Map()
  const entries=library.fileIndex.flatMap(row=>[row.workspace,...row.workspace?.history ?? []])
  for (const w of entries) {
    if (!w || w.single) continue
    const entry=activity.get(w.folder) ?? {order:0,removedAt:-1,taskRemovedAt:-1}
    entry.order=Math.max(entry.order,w.openOrder??0,w.recentOrder??0)
    entry.removedAt=Math.max(entry.removedAt,w.removedAt??-1)
    entry.taskRemovedAt=Math.max(entry.taskRemovedAt,w.taskRemovedAt??-1)
    activity.set(w.folder,entry)
  }
  return [...owners.values()].map(owner=>({owner,folder:owner.workspace.folder,...activity.get(owner.workspace.folder)}))
    .sort((a,b)=>b.order-a.order)
}

// The browser gets relative labels and opaque choices, never a full
// filesystem path, another task's browser URL or a conversation ID.
function choices(app,source,all=false) {
  const items=[]
  let recentCount=0
  for (const {owner,folder,order,removedAt,taskRemovedAt} of taskFolders(app.library)) {
    const removed=removedAt>=order
    if (taskRemovedAt>=order || (!all && removed)) continue
    try { source.workspace.checkedFolder(folder) }
    catch { continue } // Missing, unavailable or replaced by a symlink.
    // Even in the full list, removal needs a separate key for one of the
    // five visible recents. Count only folders that passed validation.
    const recentKey=!removed && recentCount<5
      ? createHash('sha256').update(source.taskKey ?? source.key).update(folder).digest('base64url')
      : undefined
    if (recentKey) recentCount++
    const key=all
      ? 'task:'+createHash('sha256').update(source.taskKey ?? source.key).update('\0tasks\0').update(folder).digest('base64url')
      : recentKey
    items.push({key,recentKey,folder,name:basename(folder),owner,order})
    if (!all && recentCount===5) break
  }
  return items
}

function resolveChoice(app,source,body,all) {
  const choice=choices(app,source,all).find(item=>item.key===body.folderKey)
  if (!choice || body.documentId!==source.doc.id) throw new Failure('任务已变化，请重新打开文件夹菜单。',409)
  return choice
}

// Only hide the list entry. The native picker and the chat can still
// resolve the binding and make it visible again with a newer open order.
export function hideFolder(library,{owner,order},all) {
  const field=all ? 'taskRemovedAt' : 'removedAt'
  if (owner.savedBy) {
    const board=owner.savedBy
    const history=board.workspace.history.map(w=>w===owner.workspace ? {...w,[field]:order} : w)
    library.select(board,{...board.workspace,history})
  } else library.select(library.opened.get(owner.id) ?? owner,{...owner.workspace,[field]:order})
}

export async function removeFromList(app,source,body,all) {
  hideFolder(app.library,resolveChoice(app,source,body,all),all)
  return {folders:await listFolders(app,source,all || body.fromTasks===true)}
}

// Keep a slow or offline Codex project list from blocking the picker.
// This short-lived lookup is for labels only, never for session routing.
async function menuRoots(app) {
  if (!app.menuProjects || app.menuProjects.until<=Date.now()) {
    app.menuProjects={until:Date.now()+15000,roots:app.projectRoots().catch(()=>null)}
  }
  return Promise.race([app.menuProjects.roots,delay(350,null,{ref:false})])
}

export function folderParent(folder,roots,library) {
  const parent=dirname(folder)
  if (parent===(library.localDraftsPath ?? library.draftsPath)) return '本机草稿箱'
  // Walk actual ancestors so nested projects take precedence and a sibling
  // with the same string prefix cannot be mistaken for a project directory.
  for (let root=folder;root!==dirname(root);root=dirname(root)) {
    if (roots?.has(root) || root===library.projectPath) {
      return relative(dirname(root),parent) || undefined
    }
  }
  if (library.isDraftTask(folder)) return relative(dirname(dirname(parent)),parent)
  return parent===homedir() ? '~' : basename(parent) || undefined
}

// Native recents include loose files as well as documents in bound tasks.
// The label is for display only. AppKit still opens the original file path.
export function recentDirectory(file,roots,library) {
  const folder=dirname(file)
  if (folder===library.localDraftsPath) return '本机草稿箱'
  if (folder===homedir()) return '~'
  if (folder===dirname(folder)) return folder
  const parent=folderParent(folder,roots,library)
  return parent ? parent+'/'+basename(folder) : basename(folder)
}

export async function listFolders(app,source,all=false) {
  const roots=await menuRoots(app) ?? app.recentRoots
  const items=choices(app,source,all)
  return items.map(({key,recentKey,name,folder})=>({
    key,name,...(all && recentKey ? {recentKey} : {}),
    current:source.listing ? source.listing.folder===folder : source.workspace.bound && source.workspace.folder===folder,
    canRename:canRenameFolder({folder,bound:true,library:app.library}),
    parent:folderParent(folder,roots,app.library)
  }))
}

export function folderChoice(app,source,body) {
  const all=typeof body.folderKey==='string' && body.folderKey.startsWith('task:')
  return resolveChoice(app,source,body,all)
}

export async function linkFolder(app,source,folder) {
  const result=await openFolder(app,source,folder)
  if (!result.confirmation) return result
  // Both entry points use the same native dialog. The browser cannot submit
  // a decision, change the selected path, or see the confirmation token.
  app.notify?.({event:'confirmFolder',confirmation:result.confirmation})
  return {ok:true}
}

export async function resolveFolder(app,decision) {
  const pending=app.folderPrompt
  if (!pending || decision?.token!==pending.token) throw new Failure('这次选择已失效，请重新选择文件夹。',409)
  app.folderPrompt=null
  if (decision.choice==='cancel') return
  const {source,folder,from,documentId,threadId,order}=pending
  const changed=()=>source.workspace.folder!==from || source.doc.id!==documentId ||
    source.task.data.current!==threadId || app.openOrder!==order
  if (!['new','rebind'].includes(decision.choice) || changed()) {
    throw new Failure('任务已变化，请重新选择文件夹。',409)
  }
  // Resolve the destination before writing an untitled file. Passing an
  // explicit undefined keeps an unmatched folder outside any project.
  let project
  try { project=await app.projectForFolder(folder) }
  catch (error) {
    if (decision.choice!=='rebind' || error instanceof ProjectCancelled) throw error
    throw new Failure(error.message+' 已保留原文件夹关联。',error.status ?? 503)
  }
  if (changed()) throw new Failure('任务已变化，请重新选择文件夹。',409)
  return openFolder(app,source,folder,{choice:decision.choice,project,changed})
}

async function rebind(app,source,folder,{project,changed},owner) {
  const {task,workspace}=source
  const session=task.data.sessions.find(s=>s.id===task.data.current)
  if (!session || (session.kind==='ordinary' && !isOrdinary(task,session.id))) {
    throw new Failure('无法核对当前会话，已保留原文件夹关联。',409)
  }
  if (source.session.busy) throw new Failure('会话仍在执行任务，已保留原文件夹关联。请等待任务结束后重试。',409)
  source.sessionOperation='rebind'
  try {
    await app.bridge.rebind({cwd:task.directoryFor(session),session,project,folder,url:source.url},route=>{
      const latest=app.library.folderOwners().get(folder)
      if (changed() || latest?.id!==owner?.id || latest && app.library.record(latest).data.current) {
        throw new Failure('任务已变化，请重新选择文件夹。',409)
      }
      workspace.rebind(folder,session,route?.project ?? project,app.openOrder+1,route?.desktop)
      delete source.directoryCheck
      app.openOrder++
      app.current=source
      source.browsers.clear()
    })
    return {ok:true}
  } catch (error) {
    if (error.code==='BUSY') {
      throw new Failure('Codex 正在使用这个会话，已保留原文件夹关联。请在会话空闲后重试，或选择「新建会话并打开」。',409)
    }
    if (error.code==='UNCONFIRMED') {
      throw new Failure('已保留原文件夹关联，但无法确认 Codex 是否恢复了原工程和工作目录。请先在 Codex 中核对。',503)
    }
    const reason=error instanceof Failure ? error.message : '无法确认工程切换，请在 Codex 中核对会话后重试。'
    throw new Failure(reason+' 已保留原文件夹关联。',error.status ?? 503)
  } finally { source.sessionOperation=undefined }
}

// Only a validated menu choice or the native picker may supply this path.
// The five-entry limit applies to the menu, never to the binding lookup.
export async function openFolder(app,source,folder,decision) {
  if (typeof folder!=='string' || !isAbsolute(folder)) throw new Failure('请选择任务文件夹。')
  source.workspace.checkedFolder(folder)
  if (source.workspace.bound && source.workspace.folder===folder) {
    source.workspace.recordOpen(++app.openOrder,source.session.status==='connected')
    return {ok:true}
  }
  const owner=app.library.folderOwners().get(folder)
  let task=owner && app.library.record(owner)
  const documentId=source.doc.id
  const threadId=source.task.data.current
  if (decision && task?.data.current) throw new Failure('这个文件夹已有会话，请重新选择。',409)
  if (!task?.data.current && !task?.data.detached) {
    if (owner?.workspace.openOrder || owner?.ordinaryThreadId || owner?.ordinaryThreadIds?.length || owner?.threadIds?.length || task?.data.sessions.length) {
      throw new Failure('无法核对这个文件夹的原会话，已保留原有关联。',409)
    }
    if (source.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
    if (source.workspace.bound && threadId && !decision) {
      const token=randomUUID(), from=source.workspace.folder
      app.folderPrompt={token,source,folder,from,documentId,threadId,order:app.openOrder}
      const label=path=>basename(from)===basename(folder) ? path : basename(path)
      return {confirmation:{token,from:label(from),to:label(folder)}}
    }
    if (decision?.choice==='rebind') return rebind(app,source,folder,decision,owner)
    if (!decision && !source.task.data.detached) {
      source.workspace.bind(folder)
      source.workspace.recordOpen(++app.openOrder)
      app.current=source
      return {ok:true,state:app.state(source)}
    }
    // Reuse an offline folder's document if it exists. Never create a
    // throwaway draft or attach the new chat to the source task.
    if (!task) {
      const first=source.workspace.folderDocument(folder)
      task=app.library.independentTask(first,{folderBound:true})
      folder=task.workspace.folder
    }
  }
  const order=++app.openOrder
  const {activeId}=task.workspace
  let archived
  if (!decision && app.bridge.isArchived) {
    const current=task.data.current
    archived=await app.selectedArchived(task)
    if (app.openOrder!==order || source.doc.id!==documentId || source.task.data.current!==threadId ||
        task.data.current!==current || task.workspace.folder!==folder || task.workspace.activeId!==activeId) {
      throw new Failure('任务已变化，请重新选择。',409)
    }
    source.workspace.checkedFolder(folder)
  }
  const file=app.library.index.find(item=>item.id===activeId)
  if (activeId!==null && (!file?.path || !task.workspace.members.includes(activeId) || !containsDirectory(folder,dirname(file.path)))) {
    throw new Failure('找不到上次打开的文档，请检查文件位置。',404)
  }
  // Validate the active file on disk even for a previously opened view.
  const doc=activeId===null ? undefined : app.library.open({docId:activeId})
  if (task.workspace?.folder!==folder || task.workspace.single || task.workspace.closed) {
    throw new Failure('任务已变化，请重新选择。',409)
  }
  const target=app.view(task,doc)
  if (target.connecting) throw new Failure('正在连接当前任务，请稍候。',409)
  if (doc && target.doc.id!==doc.id) target.workspace.activate(doc,true,folder)
  if (decision?.choice==='new') await app.connect(target,'new',{project:decision.project})
  else await app.connect(target,'resume',{archived,openFolder:folder})
  if (app.openOrder!==order || target.workspace.folder!==folder || target.task.workspace.activeId!==activeId ||
      source.doc.id!==documentId) throw new Failure('任务已变化，请重新选择。',409)
  target.workspace.mirror()
  const launch=app.present(target,false,order)
  app.notify?.({event:'openWorkbench',...launch})
  return {ok:true}
}
