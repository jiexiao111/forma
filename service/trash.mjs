import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Failure } from './failure.mjs'
import { canRenameFolder, documentTarget } from './rename.mjs'
import { folderChoice } from './recent-folders.mjs'
import { applyFileChanges } from './workspace.mjs'

const stale=()=>new Failure('文件或任务已变化，请重新打开列表后再试。',409)
const inside=(file,dir)=>file===dir || file?.startsWith(dir+path.sep)
const helper=fileURLToPath(new URL('../../Helpers/FormaTrash',import.meta.url))

export function moveToTrash({file,dev,ino,folder}) {
  try {
    execFileSync(helper,[file,String(dev),String(ino),folder?'folder':'file'],{stdio:'ignore'})
  } catch (error) {
    if (error.status===2) throw stale()
    throw new Failure('无法移到废纸篓，请检查文件权限或磁盘是否支持废纸篓。',403)
  }
}

function inspect(app,view,folder,body) {
  const {doc}=view, {library}=app
  if (view.connecting || body.documentId!==doc.id) throw stale()
  let file
  if (folder) {
    file=view.catalogTarget ? view.catalogTarget() : folderChoice(app,view,body).folder
    if (!canRenameFolder({folder:file,bound:true,library}) || inside(helper,file) ||
        path.basename(file).startsWith('.')) {
      throw new Failure('此目录不可移到废纸篓，可以从最近打开中移除。',403)
    }
  } else if (view.catalogTarget) {
    file=view.catalogTarget()
  } else {
    file=documentTarget(view,body.name,body.directoryKey)
  }
  const stat=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
  if (!stat || (folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1n) ||
      fs.realpathSync.native(file)!==file) throw stale()
  if (!doc.empty && inside(doc.path,file) && doc.sync().version!==body.version) throw stale()
  const affected=p=>folder ? inside(p,file) : p===file
  const records=library.index.filter(r=>r.path && affected(r.path))
  const pending=records.reduce((total,r)=>total+library.pendingCount(r),0)
  const {dev,ino,ctimeNs}=stat
  return {file,folder,dev,ino,ctimeNs,records,pending}
}

// A page can only request a prompt. Only the native app receives the
// resolved path and the single-use token, over its private control channel.
export function askTrash(app,view,folder,body) {
  if (!app.notify) throw new Failure('请在本机 Forma 应用中确认。',503)
  if (app.trashPrompt) throw new Failure('请先处理当前的删除确认。',409)
  const target=inspect(app,view,folder,body)
  const token=randomUUID()
  app.trashPrompt={token,view,body,target}
  app.notify({event:'confirmTrash',trash:{token,path:target.file,folder,pending:target.pending}})
  return {ok:true}
}

function replacement(view,target,staged) {
  if (target.folder || !view.workspace.bound) return
  const {workspace}=view
  const record=target.records[0]
  if (!record || !workspace.library.fileIndex.some(r=>r.workspace?.activeId===record.id && !r.workspace.single)) return
  return workspace.adjacent(target.file,staged)
}

export function resolveTrash(app,decision) {
  const prompt=app.trashPrompt
  if (!prompt || prompt.token!==decision?.token) throw stale()
  app.trashPrompt=null
  if (decision.choice==='cancel') return
  if (decision.choice!=='trash') throw stale()
  const {target,view,body}=prompt, {library}=app
  const current=inspect(app,view,target.folder,body)
  if (['file','dev','ino','ctimeNs','pending'].some(key=>current[key]!==target[key])) throw stale()
  const removed=new Set(current.records.map(r=>r.id))
  const staged=[], patches=new Map(), switches=new Map()
  try {
    const next=replacement(view,current,staged)
    // A task and its original document can share an ID. Keep its chat
    // record, but never attach old suggestions to a later same-name file.
    for (const item of library.fileIndex) {
      const patch={}
      if (removed.has(item.id)) Object.assign(patch,{path:undefined,name:undefined})
      const w=item.workspace
      const closesFolder=w && target.folder && inside(w.folder,target.file)
      const closesFile=w ? w.single && removed.has(w.activeId) :
        removed.has(item.id) && (item.ordinaryThreadId || item.threadIds?.length || app.views.has(item.id))
      if (closesFolder || closesFile) {
        patch.workspace={folder:w?.folder ?? path.dirname(item.path),activeId:null,members:[],single:true,closed:true}
        if (w?.display) patch.workspace.display=w.display
        switches.set(item.id,null)
      } else if (w && (removed.has(w.activeId) || w.members.some(id=>removed.has(id)))) {
        const members=w.members.filter(id=>!removed.has(id))
        patch.workspace={...w,members}
        if (removed.has(w.activeId)) {
          patch.workspace.activeId=next?.id ?? null
          if (next && !members.includes(next.id)) members.push(next.id)
          switches.set(item.id,next)
        }
      }
      if (w?.display && removed.has(w.display.document)) {
        patch.workspace??={...w}
        delete patch.workspace.display
      }
      if (w?.history?.length) {
        const history=w.history.filter(row=>!target.folder || !inside(row.folder,target.file))
        if (closesFolder || closesFile || history.length!==w.history.length || history.some(row=>row.members.some(id=>removed.has(id)))) {
          patch.workspace??={...w}
          patch.workspace.history=history.map(row=>({...row,members:row.members.filter(id=>!removed.has(id))}))
        }
      }
      if (patch.workspace || removed.has(item.id)) patches.set(item,patch)
    }
  } catch (error) {
    library.discardStaged(staged)
    throw error
  }
  library.commitFileOperation(current,patches,staged,()=>app.trash(current))
  applyFileChanges(app,patches,switches)
}
