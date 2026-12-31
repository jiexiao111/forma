import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {receiveReviews,reviewGateway,submitReview} from '../scripts/desktop-list/channel.mjs'
import {connectMailbox,openMailbox,publish,readPacket,serviceParent} from '../scripts/desktop-list/mailbox.mjs'
import {bind} from './folder-actions.mjs'

const names=['未打开.md','指南/步骤.markdown'],original=['原稿甲','原稿乙']
const draft={name:'新目录/新稿.md',create:true,text:'新稿正文'}
const edit=({document:name,version,text})=>({name,version,edits:[{before:text,after:text+'修订'}]})

async function fixture(t,verify=()=>true) {
  const root=realpathSync(mkdtempSync(join(resolve(import.meta.dirname,'..'),'.forma-mailbox-')))
  const cwd=mkdtempSync(join(root,'forma-session-probe-'))
  const folder=join(cwd,'task'),file=name=>join(folder,name),threadId=randomUUID()
  const app=new Workbench({home:join(serviceParent(cwd),'forma'),bridge:{
    async checkOrdinary(id){ assert.equal(id,threadId) },
    async ordinaryProject(){},
    async rebind(request,commit){ commit() },
    async close(){}
  }})
  t.after(async()=>{ try { await app.close() } finally { rmSync(root,{recursive:true,force:true}) } })
  mkdirSync(file('指南'),{recursive:true})
  writeFileSync(file('当前.md'),'当前')
  names.forEach((name,i)=>writeFileSync(file(name),original[i]))
  const current=app.library.open({path:file('当前.md')},threadId)
  app.library.select(current,{folder,activeId:current.id,members:[current.id]})
  await app.fromThread({action:'open',threadId})
  const {scope}=await app.fromThread({action:'documents',threadId})
  const gateway=reviewGateway({app,threadId,folder,scope,verify})
  const call=(action,body={})=>gateway({action,threadId,...body})
  const review=async()=>(await app.request(app.current,'taskreview',{documentId:current.id})).documents
  return {app,cwd,folder,file,current,scope,call,review,gateway,threadId,root}
}

test('ordinary review queues two unopened documents and a draft together without switching focus',async t=>{
  const {app,folder,file,current,scope,call,review}=await fixture(t)
  const listing=await call('documents')
  assert.equal(listing.scope,scope)
  assert.equal(listing.kind,'ordinary')
  assert(!app.library.index.some(i=>names.some(n=>i.path===file(n))))
  const {documents}=await call('read',{scope,names})
  assert.deepEqual(documents.map(d=>d.text),original)
  const result=await call('batch',{scope,documents:[...documents.map(edit),draft]})
  assert.deepEqual(result.documents.map(d=>d.added),[1,1,1])
  const pending=await review()
  assert.equal(pending.length,3)
  assert(pending.every(d=>d.items.length===1 && d.items[0].batch))
  assert.equal(new Set(pending.map(d=>d.items[0].batch)).size,1)
  const targets=[...names,draft.name]
  const reread=await call('read',{scope,names:targets})
  assert.deepEqual(reread.documents.map(d=>d.pendingEdits.map(e=>e.after)),[['原稿甲修订'],['原稿乙修订'],[draft.text]])
  assert.deepEqual(targets.map(name=>readFileSync(file(name),'utf8')),[...original,''])
  assert.equal(app.current.workspace.folder,folder)
  assert.equal(app.current.doc.id,current.id)
})

test('a stale version, invalid directory or empty draft leaves no partial batch',async t=>{
  const {file,scope,call,review}=await fixture(t)
  const {documents}=await call('read',{scope,names})
  writeFileSync(file(names[1]),'外部修改')
  for (const bad of [edit(documents[1]),{...draft,name:'assets/资料.md'},
    {...draft,name:'../越界.md'},{...draft,name:'空稿.md',text:''}]) {
    await assert.rejects(call('batch',{scope,documents:[edit(documents[0]),draft,bad]}))
    assert.deepEqual(await review(),[])
    assert(!existsSync(file('新目录')))
    if (bad.create) assert(!existsSync(file(bad.name)))
    assert.deepEqual(names.map(n=>readFileSync(file(n),'utf8')),['原稿甲','外部修改'])
  }
})

test('the gateway rejects unrelated actions, invalid identities and failed verification',async t=>{
  let verify=()=>true
  const {app,scope,call,file,review}=await fixture(t,()=>verify())
  await call('documents')
  const forwarded=t.mock.method(app,'fromThread')
  for (const action of ['open','status','suggest','material','materials','taskdecide']) {
    await assert.rejects(call(action))
  }
  await assert.rejects(call('documents',{threadId:randomUUID()}))
  await assert.rejects(call('read',{scope:randomUUID(),names}))
  await assert.rejects(call('batch',{scope:randomUUID(),documents:[draft]}))
  for (verify of [()=>false,()=>{ throw Error('verification failed') }]) {
    await assert.rejects(call('documents'))
    await assert.rejects(call('read',{scope,names}))
    await assert.rejects(call('batch',{scope,documents:[draft]}))
  }
  assert(!forwarded.mock.calls.some(({arguments:[req]})=>req.action!=='documents' || req.threadId!==app.current.task.data.current))
  assert(!existsSync(file(draft.name)))
  assert.deepEqual(await review(),[])
})

test('rebinding the same chat never retargets the gateway to another task',async t=>{
  const {app,cwd,scope,call}=await fixture(t)
  const other=join(cwd,'other')
  mkdirSync(other)
  await bind(app,other)
  assert.equal(app.current.workspace.folder,other)
  await assert.rejects(call('documents'))
  await assert.rejects(call('batch',{scope,documents:[draft]}))
  assert(!existsSync(join(other,draft.name)))
  assert.equal(app.current.workspace.folder,other)
})

async function mailbox(t) {
  const sample=await fixture(t)
  const {root,cwd,threadId}=sample
  const home=join(root,'codex'),visual=join(home,'visualizations/2026/12/31',threadId)
  mkdirSync(visual,{recursive:true})
  const server=openMailbox({cwd,threadId,visual},home)
  const client=connectMailbox(cwd,threadId,home)
  const request={threadId,scope:sample.scope,action:'batch',documents:[draft]}
  const gateway=t.mock.fn(sample.gateway)
  const submit=body=>submitReview(client,body,3000)
  const drain=()=>submit({threadId,action:'documents'})
  const packet=(id,overrides={})=>({id,epoch:client.epoch,expires:Date.now()+10000,request,...overrides})
  return {...sample,home,visual,server,client,gateway,submit,drain,packet,request}
}

async function listen({server,gateway},run) {
  const stop=new AbortController()
  const listener=receiveReviews(server,gateway,stop.signal)
  try { await run() } finally { stop.abort();await listener;server.close() }
}

test('the mailbox recovers from an oversized reply and then delivers a batch exactly once',async t=>{
  const box=await mailbox(t)
  const {scope,file,review,threadId,submit,client}=box
  const receipts=client.replies('.')
  await listen(box,async()=>{
    writeFileSync(file('长文.md'),'x'.repeat(1024*1024))
    await assert.rejects(submit({threadId,action:'read',scope,names:['长文.md']}),/过大/)
    await assert.rejects(submit({threadId:randomUUID(),action:'documents'}),/拒绝/)
    const [a,b]=await Promise.all(names.map(name=>submit({threadId,scope,action:'read',names:[name]})))
    assert.deepEqual([a.document,b.document],names)
    const result=await submit({threadId,scope,action:'batch',documents:[edit(a),edit(b),draft]})
    assert.deepEqual(result.documents.map(d=>d.added),[1,1,1])
    assert.deepEqual((await review()).map(d=>d.items.length),[1,1,1])
    assert.deepEqual(readdirSync(client.requests('.')),[])
  })
  assert.ok(!existsSync(receipts))
})

test('expired, misaddressed and wrong-epoch requests do not reach the gateway',async t=>{
  const box=await mailbox(t)
  const {client,drain,file,gateway,packet,request,review}=box
  await assert.rejects(submitReview(client,request,0),/回执/)
  assert.deepEqual(readdirSync(client.requests('.')),[])
  const invalid=[{expires:Date.now()-1},{expires:Date.now()+60000},{id:randomUUID()},{epoch:randomUUID()}]
  const ids=invalid.map(change=>{
    const id=randomUUID()
    publish(client.requests,id+'.req',packet(id,change))
    return id
  })
  await listen(box,async()=>{
    await drain()
    for (const id of ids) assert.match(readPacket(client.replies(id+'.res')).error,/拒绝/)
    assert.deepEqual(gateway.mock.calls.map(c=>c.arguments[0].action),['documents'])
    assert.ok(!existsSync(file(draft.name)))
    assert.deepEqual(await review(),[])
  })
})

test('replaying a completed request ID with different contents never triggers a second submission',async t=>{
  const box=await mailbox(t)
  const {client,drain,file,gateway,packet,request,review}=box
  const id=randomUUID(),name=id+'.req',second={...draft,name:'另一篇.md'}
  publish(client.requests,name,packet(id))
  await listen(box,async()=>{
    await drain()
    const receipt=readPacket(client.replies(id+'.res'))
    assert.equal(receipt.result.documents[0].added,1)
    publish(client.requests,name,packet(id,{request:{...request,documents:[second]}}))
    await drain()
    assert.deepEqual(readPacket(client.replies(id+'.res')),receipt)
    assert.equal(gateway.mock.calls.filter(c=>c.arguments[0].action==='batch').length,1)
    assert.ok(!existsSync(file(second.name)))
    assert.equal((await review()).length,1)
  })
})

test('the old shared directory and a different thread inbox cannot submit even with copied IDs',async t=>{
  const box=await mailbox(t)
  const {cwd,home,threadId,client,drain,file,packet,review,gateway}=box
  const other=randomUUID(),shared=join(cwd,'.forma-review')
  assert.throws(()=>connectMailbox(cwd,other,home))
  mkdirSync(shared,{mode:0o700})
  const peer=join(home,'visualizations/2026/12/31',other,'.forma-'+client.epoch)
  mkdirSync(peer,{recursive:true,mode:0o700})
  for (const dir of [shared,peer]) {
    const id=randomUUID()
    writeFileSync(join(dir,id+'.req'),JSON.stringify(packet(id)))
  }
  await listen(box,async()=>{
    await drain()
    assert.deepEqual(gateway.mock.calls.map(c=>c.arguments[0]),[{threadId,action:'documents'}])
    assert.ok(!existsSync(file(draft.name)))
    assert.deepEqual(await review(),[])
  })
})

test('clients reject a misbound server, stale receipts and a substituted inbox',async t=>{
  const {cwd,home,visual,threadId,client,server,request}=await mailbox(t)
  const descriptor=client.replies('ready.json'),original=readPacket(descriptor)
  const connect=()=>connectMailbox(cwd,threadId,home)
  const inbox=client.requests('.'),moved=inbox+'-moved'
  try {
    assert.throws(()=>openMailbox({cwd,threadId,visual},home))
    for (const change of [{threadId:randomUUID()},{visual:cwd},{epoch:'not-an-id'}]) {
      writeFileSync(descriptor,JSON.stringify({...original,...change}))
      assert.throws(connect)
    }
    writeFileSync(descriptor,JSON.stringify(original))
    const pending=submitReview(client,request,3000)
    const [name]=readdirSync(inbox),id=name.slice(0,-4)
    server.respond(id+'.res',{id,epoch:randomUUID(),result:{accepted:true}})
    await assert.rejects(pending,/核对回执/)
    renameSync(inbox,moved)
    symlinkSync(moved,inbox)
    assert.throws(connect)
    assert.throws(()=>server.requests('.'))
    await assert.rejects(submitReview(client,request,0),/目录/)
    rmSync(inbox)
    renameSync(moved,inbox)
  } finally { server.close() }
})

test('a symlink request cannot be consumed as a valid packet or remove the target',async t=>{
  const box=await mailbox(t)
  const {cwd,client,drain,packet,review}=box
  const id=randomUUID(),path=join(cwd,'packet.json'),data=JSON.stringify(packet(id))
  writeFileSync(path,data)
  symlinkSync(path,client.requests(id+'.req'))
  await listen(box,async()=>{
    await drain()
    assert.match(readPacket(client.replies(id+'.res')).error,/拒绝/)
    assert.equal(readFileSync(path,'utf8'),data)
    assert.deepEqual(await review(),[])
  })
})

test('the host refuses project parents shared through temporary write roots',t=>{
  for (const tmp of new Set([realpathSync(tmpdir()),realpathSync('/tmp')])) {
    const sample=mkdtempSync(join(tmp,'forma-session-probe-'))
    t.after(()=>rmSync(sample,{recursive:true,force:true}))
    assert.throws(()=>serviceParent(sample),/共享可写目录/)
  }
})
