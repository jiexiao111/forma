import fs from 'node:fs'
import path from 'node:path'
import { Failure } from './failure.mjs'
import { validName } from './workspace.mjs'

const canonical=folder=>typeof folder==='string' && !folder.includes('\0') &&
  path.isAbsolute(folder) && path.resolve(folder)===folder && path.dirname(folder)!==folder

export function validateCatalog(catalog) {
  if (!Array.isArray(catalog?.folders) || !catalog.folders.every(row=>canonical(row?.path) &&
        (row.hidden===undefined || typeof row.hidden==='boolean')) ||
      !Array.isArray(catalog.documents) || !catalog.documents.every(id=>typeof id==='string' && id)) {
    throw new Failure('无法核对文件列表，请保留原文件并检查 Forma 本地数据。',500)
  }
  return catalog
}

// An explicit directory open grants access even when the directory is empty.
// A single-file open, an empty start page and a closed folder never do.
function folderChanges(index) {
  const folders=new Map()
  for (const w of index.flatMap(row=>[row.workspace,...row.workspace?.history ?? []])) {
    if (!w || w.single || w.closed || !canonical(w.folder)) continue
    const row=folders.get(w.folder) ?? {opened:0,removed:-1}
    row.opened=Math.max(row.opened,w.openOrder ?? 0,w.recentOrder ?? 0)
    row.removed=Math.max(row.removed,w.taskRemovedAt ?? -1)
    folders.set(w.folder,row)
  }
  return folders
}

// Called as part of the index transaction, including its crash recovery image.
// Migrate old opens once. Then consume only new selections, explicit removals
// and confirmed filesystem changes. Leaving a folder never revokes its grant.
export function updateCatalog(previous,previousIndex,nextIndex,source) {
  const initial=previous===undefined
  const before=folderChanges(initial || source?.file ? [] : previousIndex)
  const after=folderChanges(source?.file ? [] : nextIndex)
  const folders=new Map()
  if (!initial) {
    for (const row of validateCatalog(previous).folders) {
      const dir=row.path
      if (source?.file && (dir===source.file || dir.startsWith(source.file+path.sep))) {
        if (source.target) {
          const moved=source.target+dir.slice(source.file.length)
          folders.set(moved,{...row,path:moved})
        }
      } else if (!source?.cleanup || !before.has(dir) || after.has(dir)) {
        folders.set(dir,row)
      }
    }
  }
  for (const [dir,{opened,removed}] of after) {
    const old=before.get(dir)
    const added=!folders.has(dir) && !old
    const hidden=removed>=opened
    const changed=hidden ? removed>(old?.removed ?? -1) : opened>(old?.opened ?? 0)
    if (added || changed) folders.set(dir,hidden ? {path:dir,hidden:true} : {path:dir})
  }
  // Keep stable file IDs. Paths belong to document records so a move never
  // leaves a duplicate grant behind for a different file at the old path.
  const fileIDs=index=>new Set(index.filter(row=>row.path).map(row=>row.id))
  const current=fileIDs(nextIndex),prior=initial ? new Set() : fileIDs(previousIndex)
  const documents=new Set(initial ? [] : previous.documents.filter(id=>current.has(id)))
  for (const id of current) if (!prior.has(id)) documents.add(id)
  return {folders:[...folders.values()],documents:[...documents]}
}

// Native file discovery needs no session lookup, current selection, working
// copy or document contents. Unregistered inbox files stay ephemeral.
export function catalogRoots(library) {
  const {folders,documents}=validateCatalog(library.catalog)
  const result=new Map(), known=new Set()
  for (const row of folders) {
    if (library.isDraftRoot(row.path)) continue
    known.add(row.path)
    if (!row.hidden) result.set(row.path,{bound:true,removable:true})
  }
  const addFile=file=>{
    const folder=path.dirname(file)
    if (known.has(folder) || result.get(folder)?.bound) return
    if (!result.has(folder)) result.set(folder,{bound:false,names:new Set()})
    result.get(folder).names.add(path.basename(file))
  }
  const drafts=library.draftDirectory()
  if (drafts) {
    let entries
    try { entries=fs.readdirSync(drafts,{withFileTypes:true}) }
    catch { entries=[] }
    for (const entry of entries) {
      const file=path.join(drafts,entry.name)
      if (entry.isDirectory() && library.isDraftTask(file) && !known.has(file)) result.set(file,{bound:true})
      else if (entry.isFile() && validName(entry.name)) addFile(file)
    }
  }
  const selected=new Set(documents)
  for (const entry of library.index) if (entry.path && selected.has(entry.id)) addFile(entry.path)
  return result
}
