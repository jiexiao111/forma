import {promises as fs,lstatSync} from 'node:fs'
import path from 'node:path'
import {Failure,readFile} from './library.mjs'
import {documentFolderName} from './task-directories.mjs'
import {validName} from './workspace.mjs'
import {agentScope} from './agent-documents.mjs'

export function missingDocument(name) {
  if (typeof name!=='string' || !name.trim() || Buffer.byteLength(name)>4096 ||
      name.split('/').some(part=>!part || part.startsWith('.') || /[\\:\x00-\x1f\x7f]/.test(part))) {
    throw new Failure('请提供当前任务内的文档名或相对路径。')
  }
  return new Failure('当前任务中找不到文档「'+name+'」。',404)
}

// Collect names only. Opening a non-selected document would change the
// library index, recent order and potentially another task's working copy.
async function* candidates(area,root,recursive) {
  const stack=[root]
  while (stack.length) {
    const folder=stack.pop()
    let entries
    try { entries=await fs.readdir(area.checkedFolder(folder),{withFileTypes:true}) }
    catch (error) {
      if (folder!==root) continue
      if (error instanceof Failure) throw error
      throw new Failure('无法读取任务文件夹，请检查访问权限。',403)
    }
    for (const entry of entries) {
      if (recursive && entry.isDirectory() && documentFolderName(entry.name)) stack.push(path.join(folder,entry.name))
      if (entry.isFile() && validName(entry.name)) yield path.join(folder,entry.name)
    }
  }
}

const matches=(file,name)=>file.normalize()===name ||
  !validName(name) && path.parse(file).name.normalize()===name

function identity(file) {
  const entry=lstatSync(file,{bigint:true,throwIfNoEntry:false})
  return entry && [entry.dev,entry.ino,entry.birthtimeNs].join('/')
}

// Only a bound task may supply candidates. A loose file and a legacy
// shared draft directory never authorize a search for sibling documents.
export async function openingDocument(area,name) {
  const specified=name!==undefined
  const missing=specified && missingDocument(name)
  const {folder,library}=area
  if (!area.bound || library.isDraftRoot(folder)) {
    if (specified && (area.doc.empty || !matches(area.doc.name,name.normalize()))) throw missing
    return
  }
  const scope=agentScope(area)
  const stale=()=>new Failure('任务或文档已变化，请重新打开。',409)
  let root=folder, leaf, recursive=true
  if (specified) {
    const parts=name.split('/')
    leaf=parts.pop().normalize()
    if (parts.length) {
      recursive=false
      for (const part of parts) {
        if (!documentFolderName(part)) throw missing
        root=path.join(root,part)
        try { area.checkedFolder(root) } catch { throw missing }
      }
    }
  }

  const files=[]
  for await (const file of candidates(area,root,recursive)) {
    if (specified) {
      if (!matches(path.basename(file),leaf)) continue
      // A complete path relative to the root is always addressable, even
      // when subdirectories contain other documents with that basename.
      if (path.dirname(file)===root && path.basename(file).normalize()===leaf) {
        files.push(file)
        break
      }
      if (files.length) throw new Failure('有多篇文档名为「'+name+'」，请指定相对路径。',409)
    }
    files.push(file)
  }
  if (agentScope(area)!==scope) throw stale()
  // Random order without replacement. Unreadable, linked, oversized and
  // non-UTF-8 files cannot turn a valid alternative into a failed launch.
  while (files.length) {
    const i=specified ? 0 : Math.floor(Math.random()*files.length)
    const file=files[i]
    files[i]=files.at(-1)
    files.pop()
    try { readFile(file,{rejectLinks:true}) }
    catch (error) {
      if (!(error instanceof Failure)) throw error
      if (specified) throw error.status===404 ? missing : error
      continue
    }
    // Restoring the originating session may wait on Codex. Do not select
    // a same-named replacement that arrived during that wait.
    const original=identity(file)
    return commit=>{
      if (agentScope(area)!==scope || !original || identity(file)!==original) throw stale()
      return area.selectExisting(file,commit)
    }
  }
  if (specified) throw missing
}
