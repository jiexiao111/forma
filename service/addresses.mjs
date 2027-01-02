import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite, Failure, isOrdinary } from './library.mjs'

// Only the URL issued by the local service identifies a sidebar. Visibility
// is a hint for polling, never authority to change the selected conversation.
export function pageBinding(app,view,key) {
  const {addresses}=app, {task}=view
  if (addresses.owners.get(key)!==task.id) throw new Failure('此页面对应的会话已解绑，请从 Forma 菜单重新打开文档。',410)
  const threadId=addresses.threads.get(key)
  if (threadId) {
    if (!task.data.sessions.some(s=>s.id===threadId)) throw new Failure('此页面对应的会话已解绑，请从 Forma 菜单重新打开文档。',410)
    return {threadId,pinned:true}
  }
  // Shared addresses from earlier releases cannot identify their host chat.
  if (task.data.sessions.length>1) return {threadId:null,needsSelection:true}
  return {threadId:task.data.current ?? null}
}

// Sibling documents share one live workbench. Scope its tab to the chat
// and the issued URL so a revoked address is never focused after rebinding.
export function codexLink(threadId,browserUrl) {
  const tabId='forma-'+createHash('sha256').update(threadId+'\n'+browserUrl).digest('hex').slice(0,32)
  return 'codex://threads/'+threadId+'?browserUrl='+encodeURIComponent(browserUrl)+
    '&browserTabId='+tabId+'&browserActive=true'
}

// Only the private address book contains this composite identifier. A task,
// a file window and each bound conversation receive unrelated random URLs.
function sessionId(owner,thread) {
  if (!owner || typeof owner!=='string' || owner.includes(':') ||
      !thread || typeof thread!=='string' || thread.includes(':')) throw new Failure('无法核对会话地址。',409)
  return 'session:'+owner+':'+thread
}

// An update may probe only an already-issued address. Never allocate a new one.
export function existingAddress(library,thread) {
  const {keys,port=43821}=new WorkbenchAddresses(library)
  const task=thread && library.index.find(d=>isOrdinary(d,thread) || d.threadIds?.includes(thread))
  const pinned=task ? keys.get(sessionId(task.id,thread)) : undefined
  const key=pinned ?? keys.get(task?.id) ?? keys.get(library.index.find(d=>keys.has(d.id))?.id)
  return {origin:'http://127.0.0.1:'+port,key}
}

// Private to the local library. Keep browser capabilities out of the menu's
// recent document list, the Codex working copies and the Markdown folders.
export class WorkbenchAddresses {
  constructor(library) {
    this.file=join(library.home,'workbench.json')
    this.keys=new Map()
    this.owners=new Map()
    this.threads=new Map()
    const known=new Map(library.index.map(item=>[item.id,item]))
    try {
      const {port,keys}=JSON.parse(readFileSync(this.file,'utf8'))
      if (!Number.isInteger(port) || port<1024 || port>65535 || !Array.isArray(keys)) throw new Error()
      this.port=port
      for (const [id,key] of keys) {
        let owner=id, thread
        if (id.startsWith('session:')) {
          const parts=id.split(':')
          owner=parts[1]
          thread=parts[2]
          if (sessionId(owner,thread)!==id) throw new Error()
          const item=known.get(owner)
          // A crash between unbinding and revoking the URL must not restore it.
          if (!item || item.threadIds && !item.threadIds.includes(thread)) continue
        } else if (!known.has(id) && !(id.startsWith('file:') && known.has(id.slice(5)))) continue
        if (typeof key!=='string' || !/^[\w-]{32}$/.test(key) || this.keys.has(id) || this.owners.has(key)) throw new Error()
        this.#register(id,key,owner,thread)
      }
    } catch (error) {
      if (error.code!=='ENOENT') throw new Failure('无法读取工作台地址，请检查 Forma 本地数据。')
    }
  }
  #register(id,key,owner,thread) {
    this.keys.set(id,key)
    this.owners.set(key,owner)
    if (thread) this.threads.set(key,thread)
  }
  pin(port) {
    if (this.port===port) return
    atomicWrite(this.file,JSON.stringify({port,keys:[...this.keys]}))
    this.port=port
  }
  keyFor(owner,thread) {
    if (owner.startsWith('session:')) throw new Failure('无法核对会话地址。',409)
    const id=thread==null ? owner : sessionId(owner,thread)
    if (this.keys.has(id)) return this.keys.get(id)
    const key=randomBytes(24).toString('base64url')
    if (this.port) atomicWrite(this.file,JSON.stringify({port:this.port,keys:[...this.keys,[id,key]]}))
    this.#register(id,key,owner,thread)
    return key
  }
  // The user chose another folder on this pinned page. Keep its tab and
  // URL, without forwarding the task URL or any sibling session's address.
  movePage(key,owner,commit) {
    const thread=this.threads.get(key)
    const from=sessionId(this.owners.get(key),thread), to=sessionId(owner,thread)
    if (this.keys.get(from)!==key || this.keys.has(to)) throw new Failure('请重新核对会话地址。',409)
    const keys=new Map(this.keys)
    keys.delete(from)
    keys.set(to,key)
    const save=entries=>{
      if (this.port) atomicWrite(this.file,JSON.stringify({port:this.port,keys:[...entries]}))
    }
    save(keys)
    try { commit() }
    catch (error) { save(this.keys); throw error }
    this.keys=keys
    this.owners.set(key,owner)
  }
  // A task and its original file can share an ID but never a capability.
  retire(files,tasks) {
    for (const [key,owner] of this.owners) {
      if (!(owner.startsWith('file:') ? files.has(owner.slice(5)) : tasks.has(owner))) continue
      const thread=this.threads.get(key)
      this.keys.delete(thread ? sessionId(owner,thread) : owner)
      this.owners.delete(key)
      this.threads.delete(key)
    }
    if (this.port) atomicWrite(this.file,JSON.stringify({port:this.port,keys:[...this.keys]}))
  }
  revoke(owner,thread) {
    const id=sessionId(owner,thread)
    const key=this.keys.get(id)
    if (!key) return
    if (this.port) {
      const keys=[...this.keys].filter(([entry])=>entry!==id)
      atomicWrite(this.file,JSON.stringify({port:this.port,keys}))
    }
    this.keys.delete(id)
    this.owners.delete(key)
    this.threads.delete(key)
  }
}
