import fs from 'node:fs'
import path from 'node:path'
import {isUtf8} from 'node:buffer'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

const run=promisify(execFile)
const entry=file=>fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})
const absolute=file=>typeof file==='string' && path.isAbsolute(file) && file===path.resolve(file) && file!=='/'
const validId=id=>typeof id==='string' && /^\d+\/\d+\/-?\d+$/.test(id)
const device=id=>id.split('/')[0]
const folded=file=>file.normalize('NFD').toLowerCase()

function directoryId(dir) {
  const stat=entry(dir)
  if (!stat) return
  if (!stat.isDirectory() || fs.realpathSync.native(dir)!==dir) throw Error('目录已变化。')
  return [stat.dev,stat.ino,stat.birthtimeNs].join('/')
}

// Git can store relative paths in either direction. Never follow a link or
// read arbitrary large files while opening a document.
function pointer(file,prefix='') {
  const stat=entry(file)
  if (!stat?.isFile() || !stat.size || stat.size>8192n) throw Error('无法核实工作树。')
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const bytes=Buffer.alloc(Number(stat.size))
    if (fs.readSync(fd,bytes)!==bytes.length || !isUtf8(bytes)) throw Error('无法读取工作树。')
    const text=bytes.toString().replace(/\r?\n$/,'')
    if (!text.startsWith(prefix) || text.length===prefix.length) throw Error('工作树记录无效。')
    return path.resolve(path.dirname(file),text.slice(prefix.length))
  } finally { fs.closeSync(fd) }
}

// Stop at the nearest marker, including main checkouts, nested repositories
// and submodules. A path pattern alone is never evidence of a linked tree.
export function identifyWorktree(directory) {
  try {
    if (!absolute(directory) || !directoryId(directory)) return
    for (let root=directory;root!==path.dirname(root);root=path.dirname(root)) {
      const marker=path.join(root,'.git'), stat=entry(marker)
      if (!stat) continue
      if (!stat.isFile()) return
      const admin=pointer(marker,'gitdir: ')
      if (path.basename(path.dirname(admin))!=='worktrees') return
      const adminId=directoryId(admin)
      if (!adminId) return
      const common=pointer(path.join(admin,'commondir'))
      if (path.dirname(admin)!==path.join(common,'worktrees') ||
          pointer(path.join(admin,'gitdir'))!==marker || !entry(path.join(common,'HEAD'))?.isFile()) return
      const parent=path.dirname(root)
      const identity={root,common,admin,adminId,rootId:directoryId(root),commonId:directoryId(common),
        parentId:directoryId(parent),anchorId:directoryId(path.dirname(parent))}
      if (!Object.values(identity).every(Boolean)) return
      for (let dir=directory;dir!==root;dir=path.dirname(dir)) {
        const id=directoryId(dir)
        if (!id || device(id)!==device(identity.rootId)) return
        identity.directories??=[]
        identity.directories.push([dir,id])
      }
      return identity
    }
  } catch { /* Missing or inaccessible metadata leaves the record unclassified. */ }
}

// A visible replacement may itself go offline later. Once observed, never
// let the first repository's registration speak for the new occupant.
// null is a durable ambiguity marker; undefined is an unclassified location.
export function observedTree(previous,dir,identify=identifyWorktree) {
  if (previous===null) return null
  const current=identify(dir)
  if (!previous) return current
  if (current && (current.root!==previous.root || current.rootId!==previous.rootId ||
      current.commonId!==previous.commonId || current.adminId!==previous.adminId)) return null
  try {
    if (!current) {
      const id=directoryId(previous.root)
      if (id && id!==previous.rootId) return null
    }
  } catch { /* A transient failure is not an identified replacement. */ }
  return previous
}

// Codex can reclaim the enclosing per-task directory as well. Only accept a
// missing path beneath a surviving original directory on the same volume.
function candidate(identity,registered) {
  try {
    const {root,common,admin,adminId,rootId,commonId,parentId,anchorId}=identity
    if (![root,common,admin].every(absolute) || ![rootId,commonId,parentId,anchorId].every(validId) ||
        path.dirname(admin)!==path.join(common,'worktrees') || entry(path.join(root,'.git')) ||
        directoryId(common)!==commonId) return false
    // A new checkout with the same basename can reuse Git's administrative
    // name. A move keeps the original identity and must remain protected.
    const currentAdmin=directoryId(admin)
    if (currentAdmin) {
      if (!validId(adminId) || currentAdmin===adminId) return false
      const other=identifyWorktree(path.dirname(pointer(path.join(admin,'gitdir'))))
      if (other?.admin!==admin || other.adminId!==currentAdmin || other.commonId!==commonId ||
          other.rootId===rootId || folded(other.root)===folded(root) ||
          registered && !registered.has(folded(other.root))) return false
    }
    const parent=path.dirname(root)
    for (const [dir,expected] of [[root,rootId],[parent,parentId],[path.dirname(parent),anchorId]]) {
      const current=directoryId(dir)
      if (current) return current===expected && device(current)===device(rootId)
    }
  } catch { /* A permission error is not proof of absence. */ }
  return false
}

async function registrations(common) {
  const {stdout,stderr}=await run('/usr/bin/git',['--no-pager','--no-optional-locks','-c','core.fsmonitor=false',
    '--git-dir='+common,'worktree','list','--porcelain','-z'],{cwd:common,timeout:3000,encoding:'buffer',
    env:{PATH:'/usr/bin:/bin',TMPDIR:process.env.TMPDIR,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}})
  const text=stdout.toString()
  if (stderr.length || !isUtf8(stdout) || !text.endsWith('\0\0')) return
  const roots=text.slice(0,-2).split('\0\0').map(record=>{
    const field=record.split('\0',1)[0]
    return field.startsWith('worktree ') && field.slice(9)
  })
  // Git can silently skip unreadable administration directories. Include
  // prunable entries and require the full list plus the main checkout.
  const registry=path.join(common,'worktrees')
  const entries=directoryId(registry) ? fs.readdirSync(registry,{withFileTypes:true}) : []
  if (!roots.every(absolute) || entries.some(item=>item.isSymbolicLink()) ||
      entries.filter(item=>item.isDirectory()).length+1!==roots.length) return
  return new Set(roots.map(folded))
}

export async function unregisteredWorktrees(identities) {
  const groups=new Map(), result=new Set()
  for (const identity of identities) {
    if (!candidate(identity)) continue
    if (!groups.has(identity.common)) groups.set(identity.common,[])
    groups.get(identity.common).push(identity)
  }
  for (const [common,items] of groups) {
    try {
      const roots=await registrations(common)
      if (!roots) continue
      for (const item of items) if (!roots.has(folded(item.root)) && candidate(item,roots)) result.add(item)
    } catch { /* An offline or unsupported repository cannot confirm removal. */ }
  }
  return result
}

// Only for identities just confirmed by unregisteredWorktrees. Recheck the
// location at commit time, including new nested repositories and symlinks.
function originalParents(identity,file,folder=false) {
  if (!candidate(identity) || !absolute(file)) return false
  const {root,directories}=identity
  if (file!==root && !file.startsWith(root+path.sep)) return false
  const known=new Map(directories)
  for (let dir=folder ? file : path.dirname(file);dir.startsWith(root+path.sep);dir=path.dirname(dir)) {
    const id=directoryId(dir)
    if (id && (id!==known.get(dir) || entry(path.join(dir,'.git')))) return false
  }
  return true
}

export function confirmedMissing(identity,file) {
  try { return originalParents(identity,file) && !entry(file) }
  catch { return false }
}

// A surviving folder may contain unindexed Markdown. Bound both the number
// of directories and entries inspected, even for one very large directory.
export function confirmedEmpty(identity,folder) {
  if (confirmedMissing(identity,folder)) return true
  try {
    if (!originalParents(identity,folder,true)) return false
    const pending=[folder]
    let dirs=128,entries=2048
    while (pending.length) {
      const dir=pending.pop(), id=directoryId(dir)
      if (--dirs<0 || !id || device(id)!==device(identity.rootId)) return false
      const handle=fs.opendirSync(dir)
      try {
        for (let item; (item=handle.readSync()); ) {
          if (--entries<0 || folded(item.name)==='.git' || /\.(md|markdown)$/i.test(item.name)) return false
          if (item.isDirectory()) pending.push(path.join(dir,item.name))
          else if (!item.isFile()) return false
        }
      } finally { handle.closeSync() }
      if (directoryId(dir)!==id) return false
    }
    return originalParents(identity,folder,true)
  } catch { return false }
}
