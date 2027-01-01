import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Failure } from './failure.mjs'
import { folderChoice } from './recent-folders.mjs'
import { canRenameFolder, documentTarget, relocate, renameTarget } from './rename.mjs'

const stale=()=>new Failure('文件或任务已变化，请重新打开列表后再试。',409)

// Browser requests identify a row, never a filesystem path. Re-resolve it
// when the native picker returns; both the view and the file may have changed.
function inspect(app,view,op,body) {
  const {workspace,doc}=view, {library}=app
  const folder=op.endsWith('folder'), moving=op.startsWith('move')
  if (view.connecting || body.documentId!==doc.id) throw stale()
  let source
  if (view.catalogTarget) {
    source=view.catalogTarget()
  } else if (folder) {
    if (!moving && body.folderKey===undefined) {
      if (!workspace.bound) throw new Failure('请先选择任务文件夹。',403)
      source=workspace.folder
    } else source=folderChoice(app,view,body).folder
    if (!canRenameFolder({folder:source,bound:true,library})) throw new Failure('此文件夹不能移动或改名。',403)
    workspace.checkedFolder(source)
  } else if (!moving && body.targetName===undefined && body.directoryKey===undefined) {
    if (doc.empty) throw stale()
    workspace.documentDirectory(doc)
    source=doc.path
  } else {
    const name=moving ? body.name : body.targetName ?? doc.name
    source=documentTarget(view,name,body.directoryKey)
    if (!moving && body.targetName===undefined && source!==doc.path) throw stale()
  }
  if (!moving && body.previous!==path.basename(source)) throw stale()
  const entry=fs.lstatSync(source,{bigint:true,throwIfNoEntry:false})
  if (!entry || (folder ? !entry.isDirectory() : !entry.isFile() || entry.nlink!==1n) ||
      fs.realpathSync.native(source)!==source) throw stale()
  if (!doc.empty) {
    const active=fs.lstatSync(doc.path,{throwIfNoEntry:false})
    if (!active?.isFile() || active.nlink!==1 || fs.realpathSync.native(doc.path)!==doc.path ||
        !library.index.some(record=>record.id===doc.id && record.path===doc.path)) throw stale()
    const checkVersion=moving || body.targetName!==undefined || body.folderKey!==undefined || body.version!==undefined
    if (checkVersion && body.version!==doc.sync().version) throw stale()
  }
  const {dev,ino,ctimeNs}=entry
  return {source,folder,dev,ino,ctimeNs}
}

export function requestRelocation(app,view,op,body) {
  if ('path' in body || 'destination' in body || 'target' in body) throw new Failure('请在 Mac 上选择目标文件夹。',403)
  const item=inspect(app,view,op,body)
  const moving=op.startsWith('move')
  const target=moving ? undefined : renameTarget(app.library,item,body.name)
  if (!moving && (!item.folder || (view.workspace.bound && view.workspace.folder===item.source))) {
    relocate(app,view,item,target)
    app.notify?.({event:'renamed'})
    return
  }
  // Moving always requires a native directory choice. A different task's
  // rename is also confirmed natively, with its full path visible.
  if (!app.notify) throw new Failure('请在本机 Forma 应用中确认。',503)
  if (app.locationPrompt) throw new Failure('请先处理上一次移动或改名。',409)
  const token=randomUUID()
  app.locationPrompt={token,view,op,body:{...body},item,target,moving}
  if (moving) app.notify({event:'chooseMove',move:{token,path:item.source,folder:item.folder}})
  else app.notify({event:'confirmRename',rename:{token,path:item.source,name:path.basename(target)}})
}

export function resolveRelocation(app,cmd) {
  const prompt=app.locationPrompt
  if (!prompt || cmd.decision?.token!==prompt.token || (cmd.action==='resolveMove')!==prompt.moving) throw stale()
  app.locationPrompt=null
  const {view,op,body,item,moving}=prompt
  if (cmd.decision.choice==='cancel') return
  if (cmd.decision.choice!==(moving ? 'move' : 'rename')) throw stale()
  const current=inspect(app,view,op,body)
  if (['source','dev','ino','ctimeNs'].some(key=>current[key]!==item[key])) throw stale()
  let target=prompt.target
  if (moving) {
    if (typeof cmd.path!=='string' || !path.isAbsolute(cmd.path)) throw new Failure('请选择目标文件夹。')
    const parent=view.workspace.checkedFolder(cmd.path)
    if (item.folder && (parent===item.source || parent.startsWith(item.source+path.sep))) {
      throw new Failure('不能移到文件夹自身或其子目录中。')
    }
    target=path.join(parent,path.basename(item.source))
    if (app.library.isDraftRoot(parent) && (!item.folder || !app.library.isDraftTask(target))) {
      throw new Failure('草稿箱中每个任务使用独立文件夹，请选择具体的任务文件夹。')
    }
    if (target===item.source) throw new Failure('已经在这个文件夹里，请选择其他位置。')
  }
  relocate(app,view,item,target)
}
