import {closeSync,constants,fstatSync,openSync,readSync,realpathSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,sep} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {isDeepStrictEqual as equal} from 'node:util'

function invalid() { throw Error('无法核实实验会话的最新轮次及权限。') }
const text=s=>typeof s==='string' && s.length>0
function parse(line) {
  // JSON.parse errors can contain fragments of private messages.
  try { return JSON.parse(line) } catch { invalid() }
}

function read(fd,start,size) {
  const data=Buffer.alloc(size)
  if (readSync(fd,data,0,size,start)!==size) invalid()
  return data
}

function extract(p) {
  const {turn_id:id,cwd,active_permission_profile:profile,approval_policy:approval,
    approvals_reviewer:reviewer,permission_profile:policy,file_system_sandbox_policy:fs}=p??{}
  if (!text(id) || !text(cwd) || !isAbsolute(cwd) || !text(profile?.id) ||
      !text(approval) || !text(reviewer) || policy?.type!=='managed' || policy.network!=='restricted' ||
      !Array.isArray(fs?.entries) || !equal(fs,{kind:'restricted',entries:fs.entries}) ||
      !equal(policy.file_system,{type:'restricted',entries:fs.entries})) invalid()
  return {id,cwd,profile,approval,reviewer,policy}
}

export function readTurn(home,threadId,{active=false,first=false}={}) {
  if (!text(threadId) || !/^[a-zA-Z0-9-]+$/.test(threadId)) invalid()
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true})
  let path
  try {
    path=db.prepare('SELECT rollout_path FROM threads WHERE id=?').get(threadId)?.rollout_path
  } finally { db.close() }
  const root=join(realpathSync(home),'sessions')+sep
  if (!text(path) || !isAbsolute(path) || !basename(path).endsWith('-'+threadId+'.jsonl')) invalid()
  const file=join(realpathSync(dirname(path)),basename(path))
  if (!file.startsWith(root)) invalid()
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1) invalid()
    const head=read(fd,0,Math.min(stat.size,256*1024))
    const eol=head.indexOf(10)
    if (eol<0) invalid()
    const meta=parse(head.toString('utf8',0,eol))
    if (meta?.type!=='session_meta' || meta.payload?.id!==threadId) invalid()
    const start=Math.max(0,stat.size-8*1024*1024)
    const tail=read(fd,start,stat.size-start)
    if (fstatSync(fd).size!==stat.size) invalid()
    let end=tail.length,current,started
    while (end>0) {
      const i=tail.lastIndexOf(10,end-1)
      if (i<0 && start>0) break
      if (i+1<end) {
        const record=parse(tail.toString('utf8',i+1,end))
        if (record?.type==='turn_context' && !current) {
          current=extract(record.payload)
          if (!active && !first) return current
        }
        if (record?.type==='event_msg') {
          const {type,turn_id}=record.payload
          if (active && !started && ['task_complete','turn_aborted','task_aborted'].includes(type)) invalid()
          if (type==='task_started') {
            if (started || !current || current.id!==turn_id) invalid()
            started=true
            if (!first) return current
          }
        }
      }
      end=i
    }
    if (first && started && start===0) return current
    invalid()
  } finally { closeSync(fd) }
}
