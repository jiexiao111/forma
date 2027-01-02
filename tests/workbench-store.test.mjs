import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import fs from 'node:fs'
import {Library} from '../service/library.mjs'
import {Workbench} from '../service/workbench.mjs'
import {agentScope} from '../service/agent-documents.mjs'
import {FileArea} from '../service/workspace.mjs'
import {existingAddress} from '../service/addresses.mjs'
import {managedReferences} from '../service/material-reader.mjs'

function setup(t) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-stores-')))
  const home=join(root,'profile'), records=join(home,'Records'), a=join(root,'甲'), b=join(root,'乙')
  const index=join(home,'library.json')
  for (const dir of [records,a,b]) fs.mkdirSync(dir,{recursive:true})
  const events=[], created=[]
  let app
  const bridge={async checkOrdinary(){return true},async verify(){return true},async read(){return {turns:[]}},
    async create(info){created.push(info);return randomUUID()},async close(){}}
  const start=async()=>{
    await app?.close()
    app=new Workbench({home,bridge,notify:e=>events.push(e)})
    app.origin='http://127.0.0.1:12345'
    app.addresses.pin(12345)
    return app
  }
  t.after(async()=>{ await app?.close();fs.rmSync(root,{recursive:true,force:true}) })
  const write=(id,body)=>fs.writeFileSync(join(records,id+'.json'),JSON.stringify({pending:[],sources:[],...body}))
  const open=threadId=>app.fromThread({action:'open',threadId})
  const pick=async(key,path)=>{
    const v=app.resolveView(key)
    await app.pageRequest(v,key,'choose',{documentId:v.doc.id,listingId:app.state(v).listingId})
    await app.command({action:'browseFolder',docId:events.at(-1).docId,path})
  }
  return {start,home,index,a,b,write,open,pick,created}
}

test('v1 migrates credentials, old addresses, held editor and parked review range exactly once',async t=>{
  const {start,home,index,a,b,write,open,pick}=setup(t)
  const original=randomUUID(), active=randomUUID(), parked=randomUUID(),threadId=randomUUID(),file=join(a,'原稿.md')
  fs.writeFileSync(file,'旧正文')
  const old={id:parked,threadIds:[],workspace:{folder:a,members:[original],activeId:original,scopeOwner:randomUUID()}}
  const prior=agentScope(Object.assign(new FileArea(new Library(home),a,true),{owner:old}))
  const legacy=JSON.stringify([{id:original,name:'原稿.md',path:file,threadIds:[]},old,
    {id:active,ordinaryThreadId:threadId,threadIds:[threadId],workspace:{folder:b,activeId:null,members:[],
      selection:randomUUID(),display:{threadId,task:parked,document:original}}}])
  write(active,{current:threadId,sessions:[{id:threadId,kind:'ordinary',seen:[],createdAt:1}]})
  write(parked,{sessions:[],current:null,lastOrdinary:threadId})
  write(original,{sessions:[],pending:[{id:'prior-proposal'}]})
  fs.writeFileSync(index,legacy)
  const key='k'.repeat(32)
  const addresses=JSON.stringify({port:12345,keys:[['session:'+active+':'+threadId,key]]})
  fs.writeFileSync(join(home,'workbench.json'),addresses)
  const preview=new Library(home,{initialize:false})
  assert.equal(existingAddress(preview,threadId).key,key)
  assert.equal(fs.readFileSync(index,'utf8'),legacy)
  const app=await start()
  const store=JSON.parse(fs.readFileSync(index))
  assert.equal(store.version,2)
  assert.equal(store.workbenches.length,1)
  const [board]=store.workbenches
  assert.equal(board.folder,b)
  assert.equal(board.documentId,original)
  assert.equal(board.threadId,threadId)
  assert(!store.records.some(item=>item.workspace || item.threadIds))
  assert.equal(app.resolveView(key).doc.path,file)
  await open(threadId)
  await pick(key,a)
  const result=await app.fromThread({action:'documents',threadId})
  assert.equal(result.scope,prior)
  assert.equal(result.documents[0].pending,1)
  const next=await start()
  assert.equal(next.resolveView(key).doc.id,original)
  assert.equal(next.library.workbench(threadId).id,board.id)
  const backups=fs.readdirSync(join(home,'Backups')).sort()
  assert.equal(backups.length,2)
  assert.equal(fs.readFileSync(join(home,'Backups',backups[0]),'utf8'),legacy)
  assert.equal(fs.readFileSync(join(home,'Backups',backups[1]),'utf8'),addresses)
  assert.equal(fs.readFileSync(file,'utf8'),'旧正文')
})

test('migration refuses ambiguous ownership without rewriting originals or old index',()=>{
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-invalid-index-')))
  try {
    const thread=randomUUID(),index=join(root,'library.json')
    fs.mkdirSync(join(root,'Records'))
    const records=[randomUUID(),randomUUID()].map(id=>{
      fs.writeFileSync(join(root,'Records',id+'.json'),JSON.stringify({current:thread,sessions:[{id:thread,kind:'ordinary'}]}))
      return {id,threadIds:[thread],ordinaryThreadId:thread}
    })
    const before=JSON.stringify(records)
    fs.writeFileSync(index,before)
    assert.throws(()=>new Library(root),/无法唯一核对/)
    assert.equal(fs.readFileSync(index,'utf8'),before)
  } finally {fs.rmSync(root,{recursive:true,force:true})}
})

test('one shared file, two reader workbenches, independent copies and selection across restart',async t=>{
  const {a,start,created,home,index}=setup(t)
  for (const name of ['共同','左','右']) fs.writeFileSync(join(a,name+'.md'),name)
  const app=await start(), doc=app.library.open({path:join(a,'共同.md')})
  const view=app.view(app.library.independentTask(doc,{folderBound:true}))
  const readers=[]
  for (const name of ['左','右']) {
    await app.connect(view,'new',{kind:'readonly'})
    readers.push({name,key:view.key,id:view.task.data.current,cwd:created.at(-1).cwd})
  }
  assert.notEqual(readers[0].cwd,readers[1].cwd)
  assert.equal(new Set(JSON.parse(fs.readFileSync(index)).workbenches.map(b=>b.id)).size,2)
  for (const {name,key} of readers) {
    const page=app.resolveView(key)
    assert.equal(page.doc.id,doc.id)
    await app.pageRequest(page,key,'select',{documentId:doc.id,name:name+'.md'})
  }
  const [first,second]=readers
  const page=app.resolveView(second.key)
  const response=await app.pageRequest(page,second.key,'session',{action:'restore',threadId:first.id,
    documentId:page.doc.id,currentId:second.id})
  assert.equal(response.session.currentId,second.id)
  assert.equal(response.text,second.name)
  assert.equal(app.resolveView(first.key).doc.name,first.name+'.md')
  const next=await start()
  for (const {name,key,id,cwd} of readers) {
    const page=next.resolveView(key)
    assert.equal(page.doc.name,name+'.md')
    assert.equal(managedReferences(home,{action:'read',threadId:id}).text,name)
    assert(fs.readFileSync(join(cwd,'current.md'),'utf8').endsWith(name))
  }
})

test('a folder-only workbench has no synthetic document and changes neither identity nor address',async t=>{
  const {start,open,pick,a,b,index}=setup(t)
  const app=await start(),threadId=randomUUID()
  await open(threadId)
  const {key}=app.current
  const persisted=()=>JSON.parse(fs.readFileSync(index)).workbenches
  const [initial]=persisted()
  assert.equal(initial.folder,null)
  assert.equal(initial.documentId,null)
  for (const dir of [a,b,a]) {
    await pick(key,dir)
    const [board]=persisted()
    assert.equal(board.id,initial.id)
    assert.equal(board.folder,dir)
    assert.equal(board.documentId,null)
    assert.equal(app.current.key,key)
    assert.equal(app.library.index.length,1)
    assert.deepEqual(fs.readdirSync(dir),[])
  }
  fs.writeFileSync(join(a,'已有.md'),'原文')
  assert.equal((await open(threadId)).empty,true)
  assert.equal((await app.fromThread({action:'documents',threadId})).documents.length,1)
  assert.equal(persisted()[0].documentId,null)
})

test('an immediate Skill open joins the same page recovery after restart',async t=>{
  const {a,start,open}=setup(t)
  const file=join(a,'原稿.md')
  fs.writeFileSync(file,'原文')
  const app=await start()
  const view=app.view(app.library.independentTask(app.library.open({path:file}),{folderBound:true}))
  await app.connect(view,'new',{kind:'readonly'})
  const {key}=view,id=view.task.data.current
  const next=await start()
  const verify=Promise.withResolvers()
  let checks=0
  next.bridge.verify=()=>{checks++;return verify.promise}
  const page=next.resolveView(key)
  assert.equal(page.connecting,true)
  const opening=open(id)
  verify.resolve(true)
  assert.equal((await opening).opening,true)
  assert.equal(checks,1)
  assert.equal(next.resolveView(key).doc.path,file)
  assert.equal(page.resuming,undefined)
})

test('a transfer confirms the exact background workbench, including its folder choice',async t=>{
  const {start,open,pick,a,b}=setup(t)
  const app=await start(),thread=randomUUID(),target=randomUUID()
  await open(thread)
  const first=app.current,key=first.key
  await pick(key,a)
  fs.writeFileSync(join(a,'原稿.md'),'原文')
  await app.pageRequest(first,key,'select',{documentId:first.doc.id,listingId:app.state(first).listingId,name:'原稿.md'})
  await app.connect(first,'new',{kind:'readonly',project:undefined})
  await pick(key,b)
  await open(target)
  const second=app.current,documentId=second.doc.id
  app.bridge.listThreads=async()=>({threads:[{id:thread,kind:'ordinary'}]})
  const {items:[choice]}=await app.request(second,'bindoptions',{documentId})
  assert.equal(choice.boundTo,'乙')
  assert.equal(first.workspace.folder,a)
  await pick(key,a)
  await assert.rejects(app.request(second,'bindsession',{documentId,threadKey:choice.key,currentId:target,transfer:true}),{status:409})
  assert.equal(app.library.workbench(thread).recordId,first.task.id)
})
