import { open, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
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

function permissionRecord(home,id) {
  // Optional on older Node / Codex versions. No migrations, writes or locks
  // held across calls. Query just this thread, never its title or messages.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true})
  try {
    return db.prepare(`SELECT thread_source, project_id, cwd, rollout_path,
      approval_mode, sandbox_policy FROM threads WHERE id=?`).get(id)
  } finally { db.close() }
}

// Only parse the bounded first metadata record, never scan conversation items.
async function sessionHeader(home,thread) {
  const path=await realpath(thread.path)
  if (!path.startsWith(join(await realpath(home),'sessions')+sep) ||
      !path.endsWith(thread.id+'.jsonl')) return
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

// Only for a previously bound, task-tagged chat. A missing record (undefined)
// permits a full check via Codex. A contradictory record (false) must never
// be overwritten by resuming the thread with new permission overrides.
export async function checkDesktopReadOnly(home,thread,expected,verifiedPath) {
  try {
    if (!thread.path || !expected.runtimeWorkspaceRoots || expected.desktop?.pending ||
        thread.projectId!==expected.projectId || thread.cwd!==expected.cwd) return false
    if (thread.environments!=null && (thread.environments.length!==1 ||
        !isDeepStrictEqual(thread.environments[0].runtimeWorkspaceRoots,expected.runtimeWorkspaceRoots))) return false
    if (verifiedPath) {
      if (thread.path!==verifiedPath) return false
    } else {
      const meta=await sessionHeader(home,thread)
      if (!meta) return
      if (meta.id!==thread.id || meta.thread_source!==expected.threadSource ||
          !isDeepStrictEqual(meta.runtime_workspace_roots,expected.runtimeWorkspaceRoots)) return false
    }
    const row=permissionRecord(home,thread.id)
    if (!row) return
    return row.thread_source===expected.threadSource && row.project_id===expected.projectId &&
      row.cwd===expected.cwd && row.rollout_path===thread.path && row.approval_mode==='never' &&
      isDeepStrictEqual(JSON.parse(row.sandbox_policy),readOnly)
  } catch { return undefined } // Missing, busy or unknown stores cannot establish read-only access.
}
