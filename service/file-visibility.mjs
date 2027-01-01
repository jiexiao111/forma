import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, Failure } from './library.mjs'

// This is a view preference, never a source of paths to open or to enumerate.
const config = library => path.join(library.home,'ignored-paths.json')

function validName(name) {
  return typeof name==='string' && name!=='' && name!=='.' && name!=='..' &&
    !name.includes('\0') && path.basename(name)===name
}

// Existing path rules remain unchanged. A name rule never needs a source path.
function validRule(rule) {
  if (typeof rule?.folder!=='boolean') return false
  if (rule.name!==undefined) return rule.path===undefined && validName(rule.name)
  return typeof rule.path==='string' && !rule.path.includes('\0') && path.resolve(rule.path)===rule.path
}

function read(library) {
  const file=config(library)
  try {
    const entry=fs.lstatSync(file,{throwIfNoEntry:false})
    if (!entry) return []
    if (!entry.isFile() || entry.nlink!==1) throw Error()
    const rules=JSON.parse(fs.readFileSync(file,'utf8'))
    if (!Array.isArray(rules) || !rules.every(validRule)) throw Error()
    return rules
  } catch {
    throw new Failure('无法读取忽略列表。请检查 Forma 的 ignored-paths.json，原配置已保留。')
  }
}

export function fileVisibility(app) {
  // Keep the file browser usable if an optional preference was damaged.
  let entries
  try { entries=read(app.library) }
  catch { entries=app.ignoredPaths ?? [] }
  const folders=new Set(), files=new Set(), folderNames=new Set(), fileNames=new Set()
  for (const item of entries) {
    if (item.name!==undefined) (item.folder ? folderNames : fileNames).add(item.name)
    else (item.folder ? folders : files).add(item.path)
  }
  // Match names up to a project, enclosing task or loose file location,
  // even if filtering shortens the displayed path. Skip system ancestors.
  const localRoots=new Set()
  function hidden(folder) {
    if (!folders.size && !folderNames.size) return false
    let match=false
    for (let dir=folder;;dir=path.dirname(dir)) {
      if (folders.has(dir)) return true
      if (folderNames.has(path.basename(dir))) match=true
      if (match && (dir===folder || app.fileRoots.has(dir) || localRoots.has(dir))) return true
      if (path.dirname(dir)===dir) return false
    }
  }
  return {entries,hidden,localRoots,
    folder:(dir,name)=>folders.has(dir) || folderNames.has(name),
    file:(file,name)=>files.has(file) || fileNames.has(name)}
}

// Only an actual row can be ignored, including display-only intermediate
// directories. Restoring a stale rule must work even after the path disappears.
function listed(rows,file,folder) {
  const dir=folder ? file : path.dirname(file)
  return rows.some(row=>row.path===dir ? folder || row.documents.includes(path.basename(file)) :
    row.directories && listed(row.directories,file,folder))
}

export function changeVisibility(app,{operation,path:file,folder}) {
  const entries=read(app.library)
  const add=operation==='ignore' || operation==='ignoreGlobal'
  const global=operation==='ignoreGlobal' || operation==='restoreGlobal'
  const rule=global ? {name:add ? path.basename(file) : file,folder} : {path:file,folder}
  if (!validRule(rule)) throw new Failure('请核对要忽略的文件或文件夹。')
  const matches=item=>item.path===rule.path && item.name===rule.name && item.folder===folder
  if (add) {
    if (!listed(app.fileTree ?? [],file,folder)) throw new Failure('文件列表已变化，请刷新后重试。',409)
    if (entries.some(matches)) return {ok:true}
    entries.push(rule)
  } else if (!entries.some(matches)) return {ok:true}
  const next=add ? entries : entries.filter(item=>!matches(item))
  atomicWrite(config(app.library),JSON.stringify(next,null,2)+'\n')
  app.ignoredPaths=next
  app.visibilityRevision=(app.visibilityRevision ?? 0)+1
  return {ok:true}
}
