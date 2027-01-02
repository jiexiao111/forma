import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkbenchAddresses, codexLink, existingAddress } from '../service/addresses.mjs'
import { planStore } from '../service/workbench-store.mjs'

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'forma-session-urls-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const id=randomUUID(), chats=[randomUUID(),randomUUID(),randomUUID()]
  const owner={id,threadIds:[...chats]}, other={id:randomUUID(),threadIds:[]}
  const library={home,index:[owner,other],boards:new Map(),workbench(id){return this.boards.get(id)}}
  const sync=()=>{library.boards=planStore(library,library.index).boards}
  sync()
  const file=join(home,'workbench.json')
  return {id,owner,other,chats,file,library,sync,load:()=>new WorkbenchAddresses(library)}
}

test('update checks the issuing chat’s own address and never allocates one for a legacy task',t=>{
  const {id,owner,other,chats:[first,second,legacy],library,file,load,sync}=fixture(t)
  const book=load()
  book.pin(34567)
  const shared=book.keyFor(id)
  const a=book.keyFor(id,first), b=book.keyFor(id,second)
  owner.ordinaryThreadIds=[second,first]
  const before=readFileSync(file,'utf8')
  assert.deepEqual(existingAddress(library,second),{origin:'http://127.0.0.1:34567',key:b})
  assert.equal(existingAddress(library,first).key,a)
  assert.equal(existingAddress(library,legacy).key,shared)
  assert.equal(existingAddress(library).key,shared)
  assert.equal(readFileSync(file,'utf8'),before)
  // The old key can still be on disk after a transfer interrupted before revocation.
  owner.threadIds.shift()
  owner.ordinaryThreadIds.pop()
  other.threadIds.push(first)
  sync()
  const moved=book.keyFor(other.id,first)
  assert.equal(existingAddress(library,first).key,moved)
})

test('a sidebar tab survives restart and cannot point at a revoked binding or another chat',t=>{
  const {id,chats:[first,second],load}=fixture(t)
  const book=load()
  book.pin(43821)
  const tab=(chat,key)=>{
    const url='http://127.0.0.1:43821/d/'+key+'/'
    const target=new URL(codexLink(chat,url))
    assert.equal(target.searchParams.get('browserUrl'),url)
    const value=target.searchParams.get('browserTabId')
    assert(value && !value.includes(key))
    return value
  }
  const key=book.keyFor(id,first)
  const initial=tab(first,key)
  assert.equal(tab(first,load().keyFor(id,first)),initial)
  assert.notEqual(tab(second,key),initial)
  book.revoke(id,first)
  assert.notEqual(tab(first,book.keyFor(id,first)),initial)
})

test('three chats have separate stable URLs alongside pre-upgrade and file-window URLs',t=>{
  const {id,chats,file,load}=fixture(t)
  const old='a'.repeat(32), local='b'.repeat(32)
  writeFileSync(file,JSON.stringify({port:43821,keys:[[id,old],['file:'+id,local]]}),{mode:0o600})
  const book=load()
  const keys=chats.map(chat=>book.keyFor(id,chat))
  assert.equal(new Set([...keys,old,local]).size,5)
  const again=load()
  assert.equal(again.port,43821)
  assert.equal(again.keyFor(id),old)
  assert.equal(again.keyFor('file:'+id),local)
  assert.equal(again.owners.get(local),'file:'+id)
  assert(!again.threads.has(local) && !again.threads.has(old))
  for (const [i,key] of keys.entries()) {
    assert.match(key,/^[\w-]{32}$/)
    assert.equal(again.owners.get(key),id)
    assert.equal(again.threads.get(key),chats[i])
    assert.equal(again.keyFor(id,chats[i]),key)
  }
  assert.equal(statSync(file).mode & 0o777,0o600)
  assert.throws(()=>again.keyFor('file:'+id,chats[0]),{status:409})
  assert.throws(()=>again.keyFor('session:'+id+':'+chats[0]),{status:409})
})

test('revocation is scoped to one binding and a new binding cannot reuse its URL',t=>{
  const {id,owner,other,chats:[first,second],file,load,sync}=fixture(t)
  const book=load()
  const old=book.keyFor(id,first), sibling=book.keyFor(id,second), task=book.keyFor(id)
  book.pin(43821)
  assert.equal(load().keyFor(id,first),old)
  owner.threadIds.shift()
  other.threadIds.push(first)
  sync()
  const moved=book.keyFor(other.id,first)
  book.revoke(id,first)
  book.revoke(id,first)
  assert.notEqual(moved,old)
  assert(!book.threads.has(old) && !book.owners.has(old))
  assert(!readFileSync(file,'utf8').includes(old))
  const again=load()
  assert.equal(again.owners.get(moved),other.id)
  assert.equal(again.threads.get(moved),first)
  assert.equal(again.keyFor(id,second),sibling)
  assert.equal(again.keyFor(id),task)
  again.revoke(other.id,first)
  other.threadIds=[]
  owner.threadIds.push(first)
  sync()
  const rebound=again.keyFor(id,first)
  assert.notEqual(rebound,old)
  assert.notEqual(rebound,moved)
  assert.equal(load().keyFor(id,first),rebound)
})

test('restart rejects stale bindings and duplicate addresses cannot alias another chat',t=>{
  const {id,owner,chats:[first,second],file,load,sync}=fixture(t)
  const book=load()
  book.pin(43821)
  const old=book.keyFor(id,first), sibling=book.keyFor(id,second)
  owner.threadIds.shift() // The process exited after committing the unbind.
  sync()
  const again=load()
  assert(!again.owners.has(old) && !again.threads.has(old))
  assert.equal(again.keyFor(id,second),sibling)
  const data=JSON.parse(readFileSync(file,'utf8'))
  data.keys.push([id,sibling])
  writeFileSync(file,JSON.stringify(data))
  assert.throws(load,/无法读取工作台地址/)
})
