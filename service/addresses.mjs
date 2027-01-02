import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite, Failure, Library } from './library.mjs'

// Only the URL issued by the local service identifies a sidebar. Visibility
// is a hint for polling, never authority to change the selected conversation.
export function pageBinding(app,view,key) {
  const {addresses}=app, {task}=view
  if (addresses.owners.get(key)!==task.id) throw new Failure('此页面对应的会话已解绑，请从 Forma 菜单重新打开文档。',410)
  const threadId=addresses.threads.get(key)
  if (threadId) {
    if (app.library.workbench(threadId)?.recordId!==task.id || !task.data.sessions.some(s=>s.id===threadId)) throw new Failure('此页面对应的会话已解绑，请从 Forma 菜单重新打开文档。',410)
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
  if (!library.boards) library=new Library(library.home,{initialize:false})
  const {keys,port=43821}=new WorkbenchAddresses(library)
  const board=thread && library.workbench(thread)
  const task=board && library.index.find(d=>d.id===board.recordId)
  const pinned=board && keys.get('board:'+board.id)
  const key=pinned ?? keys.get(task?.id) ?? keys.get(library.index.find(d=>keys.has(d.id))?.id)
  return {origin:'http://127.0.0.1:'+port,key}
}

// Private to the local library. Keep browser capabilities out of the menu's
// recent document list, the Codex working copies and the Markdown folders.
export class WorkbenchAddresses {
  constructor(library) {
    this.library=library
    this.file=join(library.home,'workbench.json')
    this.keys=new Map()
    this.owners=new Map()
    this.threads=new Map()
    const known=new Map(library.index.map(item=>[item.id,item]))
    try {
      const {port,keys}=JSON.parse(readFileSync(this.file,'utf8'))
      if (!Number.isInteger(port) || port<1024 || port>65535 || !Array.isArray(keys)) throw new Error()
      this.port=port
      const boards=new Map([...library.boards.values()].map(board=>[board.id,board]))
      for (let [id,key] of keys) {
        let owner=id, thread
        if (id.startsWith('board:')) {
          const board=boards.get(id.slice(6))
          if (!board) continue
          thread=board.threadId
          owner=board.recordId
        } else if (id.startsWith('session:')) {
          const parts=id.split(':')
          owner=parts[1]
          thread=parts[2]
          if (sessionId(owner,thread)!==id) throw new Error()
          const item=known.get(owner)
          // A crash between unbinding and revoking the URL must not restore it.
          const board=library.boards.get(thread)
          if (!item || board?.recordId!==owner) continue
          id='board:'+board.id
          this.upgrading=true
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
    if (this.port===port && !this.upgrading) return
    atomicWrite(this.file,JSON.stringify({port,keys:[...this.keys]}))
    this.port=port
    this.upgrading=false
  }
  keyFor(owner,thread) {
    if (owner.startsWith('session:') || owner.startsWith('board:') || thread!=null && owner.includes(':')) {
      throw new Failure('无法核对会话地址。',409)
    }
    const board=thread && this.library.workbench(thread)
    if (thread && board?.recordId!==owner) throw new Failure('工作台已解绑。',410)
    const id=thread==null ? owner : 'board:'+board.id
    if (this.keys.has(id)) return this.keys.get(id)
    const key=randomBytes(24).toString('base64url')
    if (this.port) atomicWrite(this.file,JSON.stringify({port:this.port,keys:[...this.keys,[id,key]]}))
    this.#register(id,key,owner,thread)
    return key
  }
  // A task and its original file can share an ID but never a capability.
  retire(files,tasks) {
    for (const [address,key] of this.keys) {
      const owner=this.owners.get(key)
      if (!(owner.startsWith('file:') ? files.has(owner.slice(5)) : tasks.has(owner))) continue
      this.keys.delete(address)
      this.owners.delete(key)
      this.threads.delete(key)
    }
    if (this.port) atomicWrite(this.file,JSON.stringify({port:this.port,keys:[...this.keys]}))
  }
  revoke(owner,thread) {
    const address=[...this.keys].find(([,key])=>this.owners.get(key)===owner && this.threads.get(key)===thread)
    if (!address) return
    const [id,key]=address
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
