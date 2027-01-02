import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { bind, openDraft } from './folder-actions.mjs'
import { snapshot } from '../service/review.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-workspace-')))
  const home=join(root,'profile'), folder=join(root,'稿件')
  mkdirSync(folder)
  writeFileSync(join(folder,'A.md'),'第一篇')
  writeFileSync(join(folder,'B.md'),'第二篇')
  const ordinary=randomUUID(), created=[], replies=new Map()
  const bridge={
    async rebind(request,commit){ commit() },
    async checkOrdinary(id){ assert.equal(id,ordinary) },
    async create(data){ created.push(data); return randomUUID() },
    async verify(){ return true },
    async read(id){ return {busy:false,turns:replies.get(id) || []} },
    async close(){}
  }
  function start() {
    const app=new Workbench({home,bridge})
    app.origin='http://127.0.0.1:12345'
    return app
  }
  let app=start()
  const restart=async()=>{ await app.close(); app=start(); return app }
  t.after(async()=>{ await app.close(); rmSync(root,{recursive:true,force:true}) })
  return {app,root,folder,ordinary,created,replies,restart}
}

const open=(app,threadId)=>app.fromThread({action:'open',threadId})
const read=(app,threadId)=>app.fromThread({action:'read',threadId})
// Older pickers let multiple tasks bind the same folder. Seed that history
// directly, since picking an existing folder now resumes it.
function addLegacyBinding(app,folder) {
  app.current.workspace.bind(folder)
  app.current.workspace.recordOpen(++app.openOrder)
}
const documents=app=>app.request(app.current,'documents',{})
const choose=(app,name,op='select')=>app.request(app.current,op,{documentId:app.current.doc.id,name})
const browse=(app,directoryKey)=>app.request(app.current,'documents',{directoryKey})
const inDirectory=(app,directoryKey,name,op='select')=>
  app.request(app.current,op,{documentId:app.current.doc.id,name,directoryKey})
const menuThread=async (app,path)=>{
  const result=await app.command({action:'open',path})
  assert.equal(app.current.doc.path,path)
  return new URL(result.url).pathname.slice(1)
}

test('browsing is passive and a selection restores the nested document, chat and pending edits after restart',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  const nested=join(folder,'专题','第 2 章')
  mkdirSync(nested,{recursive:true})
  writeFileSync(join(nested,'A.md'),'子目录初稿')
  await openDraft(app,ordinary)
  await bind(app,folder)
  const root=app.state(app.current)
  const parent=(await documents(app)).directories[0]
  const first=await browse(app,parent.key)
  assert.equal(first.parentKey,'root')
  assert.deepEqual(first.documents,[])
  const key=first.directories[0].key
  const list=await browse(app,key)
  assert.equal(list.directory,'专题/第 2 章')
  assert.equal(list.parentKey,parent.key)
  assert.equal(list.documents[0].current,false)
  assert.equal(app.current.doc.id,root.id)
  assert.equal((await read(app,ordinary)).text,'第一篇')
  const child=await inDirectory(app,key,'A.md')
  assert.equal(child.directory,list.directory)
  assert.equal(child.folder,root.folder)
  assert.equal(child.materialScope,root.materialScope)
  assert.equal(child.session.currentId,ordinary)
  assert.notEqual(child.id,root.id)
  await app.request(app.current,'save',{documentId:child.id,text:'已改稿',version:child.version})
  const draft=await read(app,ordinary)
  assert.equal(draft.text,'已改稿')
  assert.equal(draft.directory,list.directory)
  assert.equal((await browse(app,'root')).documents[0].current,false)
  await inDirectory(app,'root','A.md')
  await app.fromThread({action:'suggest',threadId:ordinary,version:draft.version,edits:[{before:'已改稿',after:'待审稿'}]})
  assert.equal((await documents(app)).documents[0].pending,0)
  assert.equal((await browse(app,key)).documents[0].pending,1)
  assert.equal((await inDirectory(app,key,'A.md')).suggestions[0].after,'待审稿')
  assert.equal(readFileSync(join(folder,'A.md'),'utf8'),'第一篇')
  assert.equal(readFileSync(join(nested,'A.md'),'utf8'),'已改稿')
  const next=await restart()
  await open(next,ordinary)
  const restored=await documents(next)
  assert.equal(restored.directory,list.directory)
  assert.equal(restored.documents[0].current,true)
  assert.equal((await browse(next,restored.parentKey)).directory,'专题')
  await inDirectory(next,'root','A.md')
  assert.equal(await menuThread(next,join(nested,'A.md')),ordinary)
  assert.equal(next.current.workspace.folder,folder)
  assert.equal(next.current.doc.id,child.id)
  assert.equal(created.length,0)
})

test('an empty subdirectory accepts a new draft without splitting the inbox task',async t=>{
  const {app,ordinary,restart}=setup(t)
  await openDraft(app,ordinary)
  const folder=app.current.workspace.folder
  mkdirSync(join(folder,'访谈'))
  assert.deepEqual((await documents(app)).directories,[])
  const marker=join(folder,'访谈','临时.MARKDOWN')
  writeFileSync(marker,'')
  const {key}=(await documents(app)).directories[0]
  rmSync(marker)
  assert.deepEqual((await documents(app)).directories,[])
  assert.deepEqual((await browse(app,key)).documents,[])
  const child=await inDirectory(app,key,'纪要','create')
  assert.equal(child.directory,'访谈')
  assert.equal(child.name,'纪要.md')
  const file=join(folder,'访谈','纪要.md')
  assert(existsSync(file))
  assert(!existsSync(join(folder,'纪要.md')))
  const next=await restart()
  const drafts=next.list().drafts
  assert.equal(drafts.length,1)
  assert.equal(drafts[0].path,file)
  await next.command({action:'open',docId:child.id})
  assert.equal(next.current.workspace.folder,folder)
  assert.equal(next.current.task.data.current,ordinary)
})

test('directories exclude material folders and links, reject paths and invalidate replaced folders',async t=>{
  const {app,root,folder,ordinary}=setup(t)
  for (const name of ['.private','assets','A.assets','node_modules','第 11 章','第 2 章']) mkdirSync(join(folder,name))
  for (const name of ['第 11 章','第 2 章']) writeFileSync(join(folder,name,'内容.md'),'')
  const foreign=join(root,'外部')
  mkdirSync(foreign)
  symlinkSync(foreign,join(folder,'目录链接'))
  await openDraft(app,ordinary)
  await bind(app,folder)
  const {directories}=await documents(app)
  assert.deepEqual(directories.map(d=>d.name),['第 2 章','第 11 章'])
  for (const key of [foreign,'../外部','第 2 章','assets',null]) {
    await assert.rejects(browse(app,key),{status:409})
    await assert.rejects(inDirectory(app,key,'新建','create'),{status:409})
  }
  const child=join(folder,directories[0].name)
  renameSync(child,join(folder,'原章节'))
  mkdirSync(child)
  await assert.rejects(inDirectory(app,directories[0].key,'新建','create'),{status:409})
  assert(!existsSync(join(child,'新建.md')))
  writeFileSync(join(child,'内容.md'),'')
  const key=(await documents(app)).directories.find(d=>d.name===directories[0].name).key
  renameSync(child,join(folder,'新章节'))
  symlinkSync(foreign,child)
  await assert.rejects(inDirectory(app,key,'新建','create'),{status:403})
  assert(!existsSync(join(foreign,'新建.md')))
  assert.equal(app.current.doc.path,join(folder,'A.md'))
})

test('the last intentional folder open wins for every file even after passive activity or restart',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  app.addresses.pin(12345)
  await openDraft(app,ordinary)
  await bind(app,folder)
  const first=app.current
  await choose(app,'B.md')
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const second=app.current, managed=second.task.data.current
  assert.notEqual(ordinary,managed)
  // B.md has only been used by the first chat. Polling that tab must not win.
  app.visible(first)
  await read(app,ordinary)
  assert.equal(await menuThread(app,join(folder,'B.md')),managed)
  await app.request(first,'openincodex',{documentId:first.doc.id})
  assert.equal(app.current,first)
  assert.equal(await menuThread(app,join(folder,'B.md')),ordinary)
  await open(app,managed)
  await open(app,ordinary)
  app.visible(second)
  app.poll()
  await setImmediate()
  const next=await restart()
  const other=next.resolveView(second.key)
  next.visible(other)
  await setImmediate()
  assert.equal(await menuThread(next,join(folder,'A.md')),ordinary)
  await open(next,managed)
  const again=await restart()
  assert.equal(await menuThread(again,join(folder,'B.md')),managed)
  assert.equal(created.length,1)
})

test('menu opens prefer the latest unarchived binding in the selected folder only',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const middle=app.current.task.data.current
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const last=app.current.task.data.current
  await app.command({action:'newDraft'}) // unrelated task
  const next=await restart()
  const lookups=[]
  next.bridge.preferredThread=async ids=>{lookups.push(ids);return {id:ids.find(id=>id!==last)}}
  assert.equal(await menuThread(next,join(folder,'B.md')),middle)
  await open(next,last)
  assert.equal(next.current.task.data.current,last)
  assert.deepEqual(lookups,[[last,middle,ordinary]])
  next.bridge.preferredThread=async ()=>{throw Error('无法查询归档状态')}
  assert.equal(await menuThread(next,join(folder,'A.md')),last)
  assert.equal(created.length,3)
})

test('recent document links match the visible current chat, even when it is not the newest binding',async t=>{
  const {app,ordinary,restart,created}=setup(t)
  await openDraft(app,ordinary)
  await choose(app,'第二篇','create')
  app.bridge.ordinaryProject=async()=>undefined
  await app.request(app.current,'session',{action:'new'})
  const managed=app.current.task.data.current
  await open(app,ordinary)
  const next=await restart()
  const path=next.list().recent.find(doc=>doc.name==='第二篇.md').path
  const check=async (current,previous)=>{
    const destination=await menuThread(next,path)
    const {session}=next.state(next.current)
    assert.equal(destination,current)
    assert.equal(session.currentId,destination)
    assert.match(session.currentTitle,/^当前会话 · .+ · [\da-f]{4}$/)
    assert.equal(session.currentTitle.slice(-4),destination.slice(-4))
    assert.deepEqual(session.history.map(item=>item.id),[previous])
  }
  await check(ordinary,managed)
  next.bridge.preferredThread=async()=>({id:managed})
  await check(managed,ordinary)
  assert.equal(created.length,1)
})

test('opening by document ID checks historical sessions before changing the binding',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  app.bridge.ordinaryProject=async()=>undefined
  await app.request(app.current,'session',{action:'new'})
  const managed=app.current.task.data.current
  const docId=app.current.doc.id
  const next=await restart()
  next.bridge.preferredThread=async ids=>({id:ids[1]})
  const result=await next.command({action:'open',docId})
  assert.equal(new URL(result.url).pathname.slice(1),ordinary)
  assert.equal(next.current.session.kind,'ordinary')
  const checks=[]
  next.bridge.verify=async ({threadId,current})=>{checks.push({threadId,current});throw Error('无法核对会话')}
  const offline=await next.command({action:'open',docId})
  assert.equal(offline.url,offline.browserUrl)
  assert.equal(next.current.task.data.current,ordinary)
  assert.deepEqual(checks,[{threadId:managed,current:false}])
  assert.equal(created.length,1)
})

test('all archived folder bindings start one chat on the same task and reuse it after restart',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const task=app.current.task, previous=task.data.current
  await app.request(app.current,'session',{action:'new'})
  const latest=task.data.current
  const archived=[latest,ordinary,previous], lookups=[]
  app.bridge.preferredThread=async ids=>{
    lookups.push(ids)
    if (ids.every(id=>archived.includes(id))) return {allArchived:true}
  }
  const project={id:randomUUID(),path:folder,name:'稿件'}
  app.bridge.projects=async()=>[project]
  const fresh=await menuThread(app,join(folder,'B.md'))
  assert.deepEqual(lookups,[archived])
  assert.ok(!archived.includes(fresh))
  assert.equal(app.current.task,task)
  assert.equal(created.at(-1).project.id,project.id)
  assert.deepEqual(task.data.sessions.map(s=>s.id),[fresh,latest,previous])
  const next=await restart()
  assert.equal(await menuThread(next,join(folder,'A.md')),fresh)
  await open(next,ordinary)
  assert.equal(next.current.task.data.current,ordinary)
  assert.equal(lookups.length,2)
  assert.equal(created.length,3)
})

test('a late archive lookup cannot start a second chat after an overlapping open',async t=>{
  const {app,folder,ordinary,created}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  const pending=Promise.withResolvers()
  app.bridge.preferredThread=()=>pending.promise
  const slow=app.command({action:'open',path:join(folder,'A.md')})
  app.bridge.preferredThread=async ()=>({allArchived:true})
  const fresh=await menuThread(app,join(folder,'B.md'))
  pending.resolve({allArchived:true})
  await assert.rejects(slow,{status:409})
  assert.equal(app.current.task.data.current,fresh)
  assert.equal(app.current.doc.name,'B.md')
  assert.equal(created.length,1)
})

test('if replacement creation fails, open offline and keep the original binding for retry',async t=>{
  const {app,folder,ordinary}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  app.bridge.preferredThread=async ()=>({allArchived:true})
  const create=app.bridge.create
  app.bridge.create=async()=>{throw Error('无法连接 Codex')}
  const path=join(folder,'B.md')
  const opened=await app.command({action:'open',path})
  assert.equal(opened.url,opened.browserUrl)
  assert.equal(app.current.session.status,'offline')
  assert.equal(app.current.task.data.current,ordinary)
  assert.equal(app.current.doc.path,path)
  app.bridge.create=create
  assert.notEqual(await menuThread(app,path),ordinary)
})

test('the preference follows a folder rename and falls back to the next bound chat on reassignment',async t=>{
  const {app,folder,ordinary,created,root,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const middle=app.current.task.data.current
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const last=app.current.task.data.current
  await app.request(app.current,'renamefolder',{previous:'稿件',documentId:app.current.doc.id,name:'改名后'})
  const moved=join(root,'改名后','B.md')
  const next=await restart()
  assert.equal(await menuThread(next,moved),last)
  const different=join(root,'另一个目录')
  mkdirSync(different)
  await bind(next,different)
  const otherFile=next.current.doc.path
  assert.equal(await menuThread(next,moved),middle)
  assert.equal(await menuThread(next,otherFile),last)
  assert.equal(created.length,2)
})

test('the draft menu shows the selected file of the most recently opened chat for a shared draft folder',async t=>{
  const {app,ordinary,restart}=setup(t)
  await openDraft(app,ordinary)
  const folder=app.current.workspace.folder
  const a=app.current.doc.path
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const second=app.current.task.data.current
  await choose(app,'第二篇','create')
  const b=app.current.doc.path
  const selected=client=>client.list().drafts.find(d=>d.path.startsWith(folder+'/')).path
  const next=await restart()
  assert.equal(selected(next),b)
  assert.equal(await menuThread(next,selected(next)),second)
  await open(next,ordinary)
  assert.equal(selected(next),a)
  assert.equal(await menuThread(next,selected(next)),ordinary)
})

test('failed attempts and a slower, earlier open cannot replace a later explicit choice',async t=>{
  const {app,folder,ordinary,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const second=app.current.task.data.current
  const check=app.bridge.checkOrdinary
  const pending=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>pending.promise
  const launches=[]
  app.notify=e=>launches.push(e.event)
  const slow=open(app,ordinary)
  await open(app,second)
  pending.resolve()
  assert.equal((await slow).opening,false)
  assert.equal(app.current.task.data.current,second)
  assert.deepEqual(launches,['openWorkbench'])
  app.bridge.checkOrdinary=async()=>{ throw Error('会话不可用') }
  await assert.rejects(open(app,ordinary),/会话不可用/)
  app.bridge.checkOrdinary=check
  const next=await restart()
  assert.equal(await menuThread(next,join(folder,'A.md')),second)
})

test('a new chat on an existing task becomes the folder default, without losing either previous chat',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  const first=app.current
  await app.command({action:'newDraft'})
  addLegacyBinding(app,folder)
  const second=app.current.task.data.current
  app.bridge.ordinaryProject=async()=>undefined
  await app.request(first,'session',{action:'new'})
  const third=first.task.data.current
  const next=await restart()
  const path=join(folder,'B.md')
  assert.equal(await menuThread(next,path),third)
  await open(next,second)
  assert.equal(await menuThread(next,path),second)
  await open(next,ordinary)
  assert.equal(await menuThread(next,path),ordinary)
  assert.equal(created.length,2)
})

test('an older delayed request cannot switch the active chat of the same task back',async t=>{
  const {app,folder,ordinary}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  app.bridge.ordinaryProject=async()=>undefined
  await app.request(app.current,'session',{action:'new'})
  const newer=app.current.task.data.current
  const pending=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>pending.promise
  const slow=open(app,ordinary)
  await open(app,newer)
  pending.resolve()
  await assert.rejects(slow,{status:409})
  assert.equal(await menuThread(app,join(folder,'B.md')),newer)
})

test('one ordinary thread follows the selected file and retains a late edit for the first file after restart',async t=>{
  const {app,folder,ordinary,created,restart}=setup(t)
  await openDraft(app,ordinary)
  const view=app.current, anchor=view.doc.id
  await bind(app,folder)
  const a=await choose(app,'A.md')
  assert.equal(a.folder,'稿件')
  const draft=await read(app,ordinary)
  assert.equal(draft.text,'第一篇')
  const b=await choose(app,'B.md')
  assert.equal(app.current,view)
  assert.equal(view.task.id,anchor)
  assert.notEqual(b.id,a.id)
  assert.equal(b.session.kind,'ordinary')
  assert.equal(new URL(b.session.url).pathname,'/'+ordinary)
  assert.equal((await read(app,ordinary)).text,'第二篇')
  const result=await app.fromThread({action:'suggest',threadId:ordinary,version:draft.version,
    edits:[{before:'第一篇',after:'改写第一篇'}]})
  assert.equal(result.added,1)
  assert.equal(result.document,'A.md')
  assert.equal(app.state(view).id,b.id)
  assert.equal(app.state(view).suggestions.length,0)
  const next=await restart()
  assert.equal((await open(next,ordinary)).document,'B.md')
  assert.equal(next.current.doc.id,b.id)
  assert.equal((await read(next,ordinary)).text,'第二篇')
  const list=await documents(next)
  assert.equal(list.bound,true)
  assert.equal(list.documents.find(d=>d.current).name,'B.md')
  assert.equal(list.documents.find(d=>d.name==='A.md').pending,1)
  const restored=await choose(next,'A.md')
  assert.equal(restored.id,a.id)
  assert.equal(restored.suggestions[0].after,'改写第一篇')
  assert.equal(readFileSync(join(folder,'A.md'),'utf8'),'第一篇')
  assert.equal(next.list().drafts.length,1)
  assert.equal(created.length,0)
})

for (const kind of ['ordinary','readonly']) test(kind+' late edits after restart load only the matched member and keep the working copy',async t=>{
  const {app,folder,ordinary,replies,restart}=setup(t)
  if (kind==='ordinary') await openDraft(app,ordinary)
  else await app.command({action:'new'})
  await bind(app,folder)
  const id=app.current.task.data.current
  for (let i=0;i<5;i++) await choose(app,'其他'+i,'create')
  const first=await choose(app,'A.md')
  const version=app.current.doc.synced
  const active=await choose(app,'B.md')
  const next=await restart()
  clearInterval(next.timer)
  await open(next,id)
  const {current,library}=next
  const copy=()=>readFileSync(join(current.task.cwd,'current.md'),'utf8')
  assert.equal(copy(),snapshot(active.id,'第二篇'))
  const opened=new Set(library.opened.keys())
  assert(!opened.has(first.id))
  assert.equal(current.workspace.byRevision('0000000000000000'),undefined)
  assert.equal(library.opened.size,opened.size)
  if (kind==='ordinary') {
    await next.fromThread({action:'suggest',threadId:id,version,edits:[{before:'第一篇',after:'修订第一篇'}]})
  } else {
    replies.set(id,[{id:'late',text:'```diff\n@@ '+version+' @@\n-第一篇\n+修订第一篇\n```'}])
    next.poll()
    await setImmediate()
  }
  assert.equal(next.state(current).taskPendingCount,1)
  assert.equal(current.doc.id,active.id)
  assert.equal(copy(),snapshot(active.id,'第二篇'))
  assert.deepEqual(new Set(library.opened.keys()),new Set([...opened,first.id]))
  const again=await restart()
  await open(again,id)
  const restored=await choose(again,'A.md')
  assert.equal(restored.text,'第一篇')
  assert.deepEqual(restored.suggestions.map(s=>s.after),['修订第一篇'])
})

test('a damaged sibling cannot block a late edit, and a changed target remains a conflict',async t=>{
  const {app,folder,ordinary,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  await choose(app,'B.md')
  const damaged=app.current.doc.metadata
  const first=await choose(app,'第一稿','create')
  await app.request(app.current,'save',{documentId:first.id,version:first.version,text:'原稿'})
  const version=app.current.doc.synced,path=app.current.doc.path
  await choose(app,'A.md')
  const next=await restart()
  writeFileSync(damaged,'{')
  writeFileSync(path,'手写')
  await open(next,ordinary)
  assert.equal(next.state(next.current).taskPendingCount,null)
  const result=await next.fromThread({action:'suggest',threadId:ordinary,version,edits:[{before:'原稿',after:'建议'}]})
  assert.equal(result.added,1)
  const review=await next.request(next.current,'taskreview',{documentId:next.current.doc.id})
  assert.deepEqual(review.unavailable,['B.md'])
  assert.deepEqual(review.documents.map(d=>d.id),[first.id])
  assert.equal(review.documents[0].items[0].conflict,true)
  assert.equal(readFileSync(path,'utf8'),'手写')
})

test('a managed thread updates its original working copy and routes a delayed diff by revision',async t=>{
  const {app,folder,created,replies,restart}=setup(t)
  const initial=await app.command({action:'new'})
  const id=new URL(initial.url).pathname.slice(1)
  const copy=()=>readFileSync(join(created[0].cwd,'current.md'),'utf8')
  await bind(app,folder)
  const a=await choose(app,'A.md')
  assert.equal(copy(),snapshot(a.id,'第一篇'))
  const version=copy().split('\n')[0].slice('VERSION '.length)
  const b=await choose(app,'B.md')
  assert.equal(copy(),snapshot(b.id,'第二篇'))
  replies.set(id,[{id:'late',text:'```diff\n@@ '+version+' @@\n-第一篇\n+修订第一篇\n```'}])
  app.poll()
  await setImmediate()
  const state=app.state(app.current)
  assert.equal(state.id,b.id)
  assert.equal(state.suggestions.length,0)
  assert.equal(copy(),snapshot(b.id,'第二篇'))
  assert.equal((await documents(app)).documents.find(d=>d.name==='A.md').pending,1)
  const next=await restart()
  assert.equal((await open(next,id)).document,'B.md')
  assert.equal(copy(),snapshot(b.id,'第二篇'))
  const restored=await choose(next,'A.md')
  assert.equal(restored.suggestions[0].after,'修订第一篇')
  assert.equal(copy(),snapshot(a.id,'第一篇'))
  assert.equal(new URL(restored.session.url).pathname,'/'+id)
  assert.notEqual(restored.session.kind,'ordinary')
  const saved=await read(next,id)
  assert.equal(saved.text,'第一篇')
  assert.equal(saved.kind,'readonly')
  assert(!JSON.stringify(saved).includes('修订第一篇'))
  const other=await next.fromThread({action:'read',threadId:id,scope:saved.scope,names:['B.md']})
  assert.equal(other.text,'第二篇')
  assert.equal(copy(),snapshot(a.id,'第一篇'))
  assert.equal(next.state(next.current).suggestions[0].after,'修订第一篇')
  await assert.rejects(next.fromThread({action:'suggest',threadId:id,version,
    edits:[{before:'第一篇',after:'绕过审阅'}]}),{status:403})
  assert.equal(created.length,1)
})

test('native single-file picks share one chat across restarts without granting access to the directory',async t=>{
  const {app,folder,created,restart}=setup(t)
  app.addresses.pin(12345)
  const a=join(folder,'A.md'), b=join(folder,'B.md'), privatePath=join(folder,'未选择.md')
  writeFileSync(privatePath,'未授权')
  const first=await app.command({action:'open',path:a})
  const source=app.current
  const state=app.state(source)
  const second=await app.command({action:'open',path:b})
  assert.equal(second.url,first.url)
  assert.equal(second.browserUrl,first.browserUrl)
  assert.equal(app.current,source)
  assert.notEqual(second.docId,first.docId)
  assert.equal(app.state(source).text,'第二篇')
  assert.equal((await documents(app)).bound,false)
  assert.deepEqual((await documents(app)).documents.map(d=>d.name),['B.md'])
  assert.deepEqual((await app.request(source,'folders',{})).folders,[])
  await assert.rejects(choose(app,'未选择.md'),{status:403})
  await assert.rejects(choose(app,'A.md'),{status:403})
  await assert.rejects(app.request(source,'save',{documentId:state.id,text:'过期',version:state.version}),{status:409})
  assert(!app.library.index.some(d=>d.path===privatePath))
  assert.equal(readFileSync(a,'utf8'),'第一篇')
  assert.equal(readFileSync(b,'utf8'),'第二篇')
  const next=await restart()
  const original=await next.command({action:'open',docId:first.docId})
  assert.equal(original.url,first.url)
  assert.equal(next.current.doc.path,a)
  const third=join(folder,'C.md')
  writeFileSync(third,'第三篇')
  const again=await restart()
  assert.equal((await again.command({action:'open',path:third})).url,first.url)
  assert.equal(again.current.doc.path,third)
  assert.equal(again.current.workspace.bound,false)
  assert.equal(created.length,1)
  await bind(again,folder)
  assert.equal((await documents(again)).bound,true)
  assert.equal((await choose(again,'A.md')).text,'第一篇')
})

test('opening a single local file leaves siblings private until the native folder picker binds them',async t=>{
  const {app,folder}=setup(t)
  await app.command({action:'open',path:join(folder,'A.md')})
  const list=await documents(app)
  assert.equal(list.bound,false)
  assert.deepEqual(list.documents.map(d=>d.name),['A.md'])
  await assert.rejects(choose(app,'B.md'))
  await assert.rejects(choose(app,'C.md','create'))
  assert(!existsSync(join(folder,'C.md')))
  await bind(app,folder)
  assert.equal((await choose(app,'B.md')).text,'第二篇')
})

test('legacy standalone chats keep their own history while a new file reuses the last explicit open',async t=>{
  const {app,folder,created,restart}=setup(t)
  const a=join(folder,'A.md'), b=join(folder,'B.md'), c=join(folder,'新选中的.md')
  // A previous release stored one independent chat per file, without a
  // workspace or an open order, even when the paths shared a parent.
  const first=randomUUID(), second=randomUUID()
  app.library.open({path:a}).attach(first)
  app.library.open({path:b}).attach(second)
  const next=await restart()
  assert.equal(await menuThread(next,a),first)
  assert.equal(await menuThread(next,b),second)
  assert.equal(await menuThread(next,a),first)
  writeFileSync(c,'新选中的内容')
  assert.equal(await menuThread(next,c),first)
  assert.equal(await menuThread(next,b),second)
  assert.equal(await menuThread(next,c),first)
  assert.equal(created.length,0)
})

test('an unavailable existing chat never causes a project lookup or replacement chat for a sibling',async t=>{
  const {app,folder,created,restart}=setup(t)
  app.addresses.pin(12345)
  const initial=await app.command({action:'open',path:join(folder,'A.md')})
  const next=await restart()
  let lookups=0
  next.bridge.projects=async()=>{lookups++;return []}
  next.bridge.verify=async()=>{throw Error('无法连接 Codex')}
  const opened=await next.command({action:'open',path:join(folder,'B.md')})
  assert.equal(opened.url,initial.browserUrl)
  assert.equal(next.current.task.data.current,new URL(initial.url).pathname.slice(1))
  assert.equal(next.current.doc.name,'B.md')
  assert.equal(next.state(next.current).text,'第二篇')
  assert.equal(created.length,1)
  assert.equal(lookups,0)
})

test('folder actions cannot escape the chosen directory, follow links or overwrite existing names',async t=>{
  const {app,root,folder,ordinary}=setup(t)
  const outside=join(root,'外部.md')
  writeFileSync(outside,'保留')
  symlinkSync(outside,join(folder,'链接.md'))
  await openDraft(app,ordinary)
  await bind(app,folder)
  const current=app.current.doc.id
  assert(!(await documents(app)).documents.some(d=>d.name==='链接.md'))
  for (const name of ['../外部.md',outside,'链接.md']) await assert.rejects(choose(app,name))
  for (const name of ['../越界.md',join(root,'越界.md'),'A.md','B.md']) await assert.rejects(choose(app,name,'create'))
  assert.equal(app.current.doc.id,current)
  assert(!existsSync(join(root,'越界.md')))
  assert.equal(readFileSync(outside,'utf8'),'保留')
  assert.equal(readFileSync(join(folder,'A.md'),'utf8'),'第一篇')
  assert.equal(readFileSync(join(folder,'B.md'),'utf8'),'第二篇')
  const fresh=await choose(app,'C.md','create')
  assert.equal(fresh.name,'C.md')
  assert.equal(readFileSync(join(folder,'C.md'),'utf8'),'')
})

test('a failed foreground creation restores the original selection and releases only its own empty file',async t=>{
  const {app,folder,ordinary,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  const before=app.current.doc, copy=join(app.current.task.cwd,'current.md')
  const snapshot=()=>[app.library.indexPath,copy].map(file=>readFileSync(file,'utf8'))
  const previous=snapshot(), file=join(folder,'新稿.md')
  const select=app.library.select
  for (const changed of [false,true]) {
    app.library.select=()=>{
      if (changed) writeFileSync(file,'其他窗口已写入')
      throw Error('index unavailable')
    }
    try { await assert.rejects(choose(app,'新稿','create'),/index unavailable/) }
    finally { app.library.select=select }
    assert.equal(existsSync(file),changed)
    assert.equal(app.current.doc,before)
    assert.deepEqual(snapshot(),previous)
    assert(!app.library.index.some(d=>d.path===file))
    assert(![...app.library.opened.values()].some(d=>d.path===file))
  }
  const next=await restart()
  await open(next,ordinary)
  assert.equal(next.current.doc.id,before.id)
  assert.equal((await choose(next,'新稿.md')).text,'其他窗口已写入')
})

test('a stale save for A cannot overwrite B even when both files contain identical text',async t=>{
  const {app,folder,ordinary}=setup(t)
  writeFileSync(join(folder,'B.md'),'第一篇')
  await openDraft(app,ordinary)
  await bind(app,folder)
  const a=await choose(app,'A.md')
  const b=await choose(app,'B.md')
  const save=state=>app.request(app.current,'save',{documentId:state.id,version:state.version,text:'新内容'})
  await assert.rejects(save(a),{status:409})
  await assert.rejects(app.request(app.current,'save',{version:a.version,text:'旧窗口'}),{status:409})
  await assert.rejects(app.request(app.current,'decide',{version:a.version,ids:['A'],decision:'accept'}),{status:409})
  assert.equal(readFileSync(join(folder,'B.md'),'utf8'),'第一篇')
  await save(b)
  assert.equal(readFileSync(join(folder,'B.md'),'utf8'),'新内容')
  assert.equal(readFileSync(join(folder,'A.md'),'utf8'),'第一篇')
})

test('menu opens other files in the bound task and never redirects the original draft to a different folder',async t=>{
  const {app,ordinary,created,folder,restart}=setup(t)
  await openDraft(app,ordinary)
  const draft=app.current.doc.id
  await bind(app,folder)
  const other=await app.command({action:'open',path:join(folder,'B.md')})
  assert.equal(new URL(other.url).pathname,'/'+ordinary)
  assert.equal(app.current.doc.name,'B.md')
  assert.equal(created.length,0)
  const old=await app.command({action:'open',docId:draft})
  assert.equal(old.docId,draft)
  assert.notEqual(old.url,other.url)
  assert.equal(old.drafts.length,1)
  const next=await restart()
  assert.equal((await open(next,ordinary)).document,'B.md')
  const earlier=await next.command({action:'open',docId:draft})
  assert.equal(earlier.docId,draft)
  assert.equal(new URL(earlier.url).pathname,new URL(old.url).pathname)
  assert.equal(created.length,1)
})

test('empty folder gets one document and reopens it without creating another draft',async t=>{
  const {app,ordinary,root,restart}=setup(t)
  const empty=join(root,'空目录')
  mkdirSync(empty)
  await openDraft(app,ordinary)
  await bind(app,empty)
  assert.equal((await documents(app)).documents.length,1)
  const created=await choose(app,'正文','create')
  const next=await restart()
  assert.equal((await open(next,ordinary)).document,created.name)
  assert.equal((await documents(next)).documents.length,2)
  const extra=await next.command({action:'new'})
  assert.equal(new URL(extra.url).pathname,'/'+ordinary)
  assert.equal(next.current.doc.path,join(empty,'未命名 2.md'))
  assert.equal((await documents(next)).documents.length,3)
  assert.equal(next.list().drafts.length,1)
})

test('task menu hides branches without eligible Markdown while agent listing retains empty folders',async t=>{
  const {app,folder,ordinary}=setup(t)
  const dir=join(folder,'程序')
  for (const name of ['空目录','assets','node_modules','.git','测试.assets']) {
    mkdirSync(join(dir,name),{recursive:true})
    if (name!=='空目录') writeFileSync(join(dir,name,'说明.md'),'')
  }
  writeFileSync(join(dir,'代码.js'),'')
  writeFileSync(join(dir,'.hidden.md'),'')
  symlinkSync(folder,join(dir,'循环'))
  symlinkSync(join(folder,'A.md'),join(dir,'链接.md'))
  await openDraft(app,ordinary)
  await bind(app,folder)
  assert.deepEqual((await documents(app)).directories,[])
  const listing=await app.fromThread({action:'documents',threadId:ordinary})
  assert.deepEqual(listing.directories,['程序'])
  const file=join(dir,'空目录','说明.MD')
  writeFileSync(file,'')
  const [parent]=(await documents(app)).directories
  assert.equal(parent.name,'程序')
  assert.deepEqual((await browse(app,parent.key)).directories.map(d=>d.name),['空目录'])
  rmSync(file)
  assert.deepEqual((await documents(app)).directories,[])
})

test('a menu open that finishes verification late cannot replace the next task',async t=>{
  const {app,ordinary}=setup(t)
  await openDraft(app,ordinary)
  const docId=app.current.doc.id
  const pending=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>pending.promise
  const slow=app.command({action:'open',docId})
  const latest=await app.command({action:'newDraft'})
  pending.resolve()
  assert.deepEqual(await slow,{cancelled:true})
  assert.equal(app.list().currentId,latest.docId)
})

test('a document choice invalidates an earlier ordinary chat activation on the same task',async t=>{
  const {app,ordinary,folder,restart}=setup(t)
  await openDraft(app,ordinary)
  await bind(app,folder)
  app.bridge.ordinaryProject=async()=>undefined
  await app.request(app.current,'session',{action:'new'})
  const current=app.current.task.data.current
  const pending=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>pending.promise
  const slow=open(app,ordinary)
  const selected=await choose(app,'B.md')
  pending.resolve()
  await assert.rejects(slow,{status:409})
  assert.equal(app.current.doc.id,selected.id)
  assert.equal(app.current.task.data.current,current)
  const next=await restart()
  await open(next,current)
  assert.equal(next.current.doc.id,selected.id)
  assert.equal(next.current.doc.path,join(folder,'B.md'))
})
