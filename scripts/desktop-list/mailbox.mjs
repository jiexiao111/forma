// Disposable desktop trials only. Authenticates relative to the two managed
// Codex sandboxes, not to other local processes running as the macOS user.
import {randomUUID} from 'node:crypto'
import {basename,dirname,join} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {lstatSync,mkdirSync,realpathSync,rmdirSync,unlinkSync} from 'node:fs'
import {closeSync,constants,fstatSync,openSync,readFileSync,renameSync,writeFileSync} from 'node:fs'

export const limit=1024*1024
function pinDirectory(dir) {
  const initial=lstatSync(dir)
  if (!initial.isDirectory() || initial.uid!==process.getuid() ||
      (initial.mode & 0o077) || realpathSync(dir)!==dir) throw Error('临时收件目录不匹配。')
  return name=>{
    const now=lstatSync(dir)
    if (now.dev!==initial.dev || now.ino!==initial.ino || realpathSync(dir)!==dir) throw Error('目录已变化。')
    return join(dir,name)
  }
}

export function publish(file,name,value) {
  const data=JSON.stringify(value)
  if (Buffer.byteLength(data)>limit) throw Error('实验收件大小超限。')
  const part=file(randomUUID()+'.part')
  writeFileSync(part,data,{flag:'wx',mode:0o600})
  renameSync(part,file(name))
}

export function readPacket(path) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const stat=fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.getuid() || stat.size>limit) {
      throw Error('无效的实验消息。')
    }
    return JSON.parse(readFileSync(fd,'utf8'))
  } finally { closeSync(fd) }
}

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// The two tested :workspace profiles both grant write access to the system
// temp directories. Neither replies nor authoritative state can live there.
export function serviceParent(cwd) {
  const parent=dirname(cwd)
  const unsafe=['/tmp','/private/tmp',realpathSync(tmpdir()),join(homedir(),'.codex','visualizations')]
  if (realpathSync(cwd)!==cwd || parent==='/' || unsafe.some(p=>parent===p || parent.startsWith(p+'/'))) {
    throw Error('服务数据不能放在沙箱共享可写目录。')
  }
  return parent
}

function endpoint(cwd,threadId) {
  if (!uuid.test(threadId) || !/^forma-session-probe-[a-zA-Z0-9]+$/.test(basename(cwd)) ||
      realpathSync(cwd)!==cwd) throw Error('需要独立的测试工程和会话。')
  // Outside the project, its writable task tree, and the thread output root.
  return join(serviceParent(cwd),'.forma-receipts-'+basename(cwd)+'-'+threadId)
}

function inbox({visual,threadId,epoch},home) {
  const root=join(home,'visualizations')+'/'
  if (!uuid.test(epoch) || typeof visual!=='string' || !visual.startsWith(root) ||
      !/^\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(visual.slice(root.length)) ||
      basename(visual)!==threadId || realpathSync(visual)!==visual ||
      !lstatSync(visual).isDirectory()) throw Error('无法核实会话专属目录。')
  return join(visual,'.forma-'+epoch)
}

// Only use the identity verified against both the saved and active policies.
// Never obtain the server-side inbox from request data or environment variables.
export function openMailbox({cwd,threadId,visual},home=join(homedir(),'.codex')) {
  const descriptor={visual,threadId,epoch:randomUUID()}
  const incoming=inbox(descriptor,home),outgoing=endpoint(cwd,threadId)
  if (incoming.startsWith(cwd+'/') || outgoing.startsWith(visual+'/')) throw Error('收件与回执位置冲突。')
  mkdirSync(outgoing,{mode:0o700})
  const reply=pinDirectory(outgoing)
  const replies=new Set()
  let requests
  try {
    mkdirSync(incoming,{mode:0o700})
    requests=pinDirectory(incoming)
    publish(reply,'ready.json',descriptor)
  } catch(error) {
    if (requests) rmdirSync(requests('.'))
    rmdirSync(outgoing)
    throw error
  }
  return {
    requests,epoch:descriptor.epoch,
    respond(name,packet) {
      publish(reply,name,packet)
      replies.add(name)
    },
    close(){
      unlinkSync(reply('ready.json'))
      for (const name of replies) unlinkSync(reply(name))
      rmdirSync(reply('.'))
      // Never recursively delete files from a directory writable by a client.
      try { rmdirSync(requests('.')) } catch { /* a timed-out client may still own a packet */ }
    }
  }
}

export function connectMailbox(cwd,threadId,home=join(homedir(),'.codex')) {
  const replies=pinDirectory(endpoint(cwd,threadId))
  const descriptor=readPacket(replies('ready.json'))
  if (descriptor.threadId!==threadId) throw Error('收稿服务与本会话不匹配。')
  return {requests:pinDirectory(inbox(descriptor,home)),replies,epoch:descriptor.epoch}
}
