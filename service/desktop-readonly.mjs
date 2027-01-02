import { open, realpath } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// Codex thread/read omits permissions and can omit environments. Accept
// only the known, exact local read-only shape.
const readOnly = {
  type:'managed',
  file_system:{type:'restricted',entries:[
    {path:{type:'special',value:{kind:'root'}},access:'read'}
  ]},
  network:'restricted'
}

function permissionRecord(home,id,owner) {
  // Optional on older Node / Codex versions. No migrations, writes or locks
  // held across calls. Query just this thread, never its title or messages.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true})
  try {
    const query=`SELECT thread_source, project_id, cwd, rollout_path,
      approval_mode, sandbox_policy FROM threads WHERE id=?`
    if (!owner) return db.prepare(query).get(id)
    // An unlisted chat needs positive evidence of visibility. Check the
    // same row as its policy, without returning any message or account data.
    return db.prepare(query+` AND archived=0 AND archived_at IS NULL
      AND first_user_message='' AND has_user_event=0 AND attached_thread_parent_id IS NULL
      AND creator_user_id=? AND creator_account_id=?`).get(id,owner.userId,owner.selectedWorkspaceAccountId)
  } finally { db.close() }
}

async function sessionPath(home,thread) {
  const path=await realpath(thread.path)
  if (!path.startsWith(join(await realpath(home),'sessions')+sep) ||
      !path.endsWith(thread.id+'.jsonl')) return
  return path
}

// Ordinary chats keep their own permissions. This only establishes that
// Codex and its local index identify the same empty, active main chat.
export async function checkEmptyOrdinary(home,thread,owner) {
  if (!owner || ![null,'user'].includes(thread.threadSource) ||
      !isAbsolute(thread.cwd) || !isAbsolute(thread.path) || !await sessionPath(home,thread)) return false
  const row=permissionRecord(home,thread.id,owner)
  return !!row && row.thread_source===thread.threadSource && row.project_id===(thread.projectId ?? null) &&
    row.cwd===thread.cwd && row.rollout_path===thread.path
}

// Only parse the bounded first metadata record, never scan conversation items.
async function sessionHeader(home,thread) {
  const path=await sessionPath(home,thread)
  if (!path) return
  const file=await open(path,'r')
  try {
    if (!(await file.stat()).isFile()) return
    const buf=Buffer.alloc(256*1024)
    let offset=0
    while (offset<buf.length) {
      const {bytesRead}=await file.read(buf,offset,Math.min(8192,buf.length-offset))
      if (!bytesRead) return
      const end=buf.subarray(offset,offset+bytesRead).indexOf(10)
      if (end>=0) {
        const header=JSON.parse(buf.toString('utf8',0,offset+end))
        if (header.type==='session_meta') return header.payload
        return
      }
      offset+=bytesRead
    }
  } finally { await file.close() }
}

// Only for a previously bound chat. Missing evidence (undefined) may allow
// a full check during a history switch, but never authorizes a first message.
// A contradictory record (false) must never be overwritten by resuming.
export async function checkDesktopReadOnly(home,thread,expected,{verifiedPath,owner}={}) {
  try {
    if (!expected.runtimeWorkspaceRoots || expected.desktop?.pending ||
        (thread.projectId ?? null)!==expected.projectId || thread.cwd!==expected.cwd) return false
    if (thread.environments!=null && (thread.environments.length!==1 ||
        !isDeepStrictEqual(thread.environments[0].runtimeWorkspaceRoots,expected.runtimeWorkspaceRoots))) return false
    if (!thread.path) return
    if (verifiedPath) {
      if (thread.path!==verifiedPath) return false
    } else {
      const meta=await sessionHeader(home,thread)
      if (!meta) return
      if (meta.id!==thread.id || meta.thread_source!==expected.threadSource ||
          !isDeepStrictEqual(meta.runtime_workspace_roots,expected.runtimeWorkspaceRoots)) return false
    }
    const row=permissionRecord(home,thread.id,owner)
    if (!row) return
    return row.thread_source===expected.threadSource && row.project_id===expected.projectId &&
      row.cwd===expected.cwd && row.rollout_path===thread.path && row.approval_mode==='never' &&
      isDeepStrictEqual(JSON.parse(row.sandbox_policy),readOnly)
  } catch { return undefined } // Missing, busy or unknown stores cannot establish read-only access.
}
