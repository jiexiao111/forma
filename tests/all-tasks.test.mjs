import {folderChoice,linkFolder} from '../service/recent-folders.mjs'
import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { bind } from './folder-actions.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-all-tasks-')))
  const home=join(root,'profile'), events=[], chats=[]
  const bridge={
    async rebind(request,commit){ commit() },
    async create() { const id=randomUUID(); chats.push(id); return id },
    async verify({threadId}) { assert(chats.includes(threadId)) },
    async read() { return {turns:[],busy:false} },
    async close() {}
  }
  function start() {
    const app=new Workbench({home,bridge,notify:event=>events.push(event)})
    app.origin='http://127.0.0.1:12345'
    app.addresses.pin(12345)
    return app
  }
  let app=start()
  t.after(async()=>{ await app.close(); rmSync(root,{recursive:true,force:true}) })
  return {app,root,events,chats,restart:async()=>{ await app.close(); app=start(); return app }}
}

async function draft(app) {
  await app.command({action:'newDraft'})
  return app.current
}
const tasks=async(app,view)=>(await app.request(view,'tasks',{})).folders
const recent=async(app,view)=>(await app.request(view,'folders',{})).folders
// Explicit session opens, separate from passive folder browsing.
const open=async(app,view,folderKey)=>linkFolder(app,view,folderChoice(app,view,{documentId:view.doc.id,folderKey}).folder)
const removeTask=(app,view,folderKey)=>app.request(view,'removetask',{documentId:view.doc.id,folderKey})

test('all tasks restores an older draft and its selected document without widening recent choices',async t=>{
  const {app,restart,events,chats,root}=setup(t)
  const target=await draft(app)
  await app.request(target,'create',{name:'正文.md',documentId:target.doc.id})
  const source=await draft(app)
  const oldKey=(await recent(app,source)).find(f=>f.name===target.workspace.name).key
  for (let i=0;i<5;i++) await draft(app)
  const next=await restart(), view=next.resolveView(source.key)
  const before=await recent(next,view)
  assert.equal(before.length,5)
  assert(!before.some(f=>f.name===target.workspace.name))
  const all=await tasks(next,view)
  assert.equal(all.length,7)
  assert.deepEqual(all.filter(f=>f.current).map(f=>f.name),[source.workspace.name])
  assert.deepEqual(await recent(next,view),before)
  const json=JSON.stringify(all)
  for (const privateValue of [root,target.key,target.task.data.current,target.doc.id,target.doc.name]) {
    assert(!json.includes(privateValue))
  }
  assert.equal(events.length,0)
  await assert.rejects(open(next,view,oldKey),{status:409})
  const choice=all.find(f=>f.name===target.workspace.name)
  await open(next,view,choice.key)
  assert.equal(next.current.doc.id,target.doc.id)
  assert.equal(next.current.task.data.current,target.task.data.current)
  assert.equal(events.at(-1).browserUrl,target.url)
  assert.equal(new URL(events.at(-1).url).pathname,'/'+target.task.data.current)
  assert.equal(view.doc.id,source.doc.id)
  assert.equal(chats.length,7)
  assert.equal((await recent(next,view))[0].name,target.workspace.name)
})

test('switching from recents uses an unarchived binding for the same folder and its last document',async t=>{
  const {app,chats,events}=setup(t)
  const older=await draft(app), latest=await draft(app)
  // Two legacy bindings have different active documents in the same folder.
  latest.workspace.bind(older.workspace.folder)
  latest.workspace.recordOpen(++app.openOrder)
  await app.request(latest,'create',{name:'正文.md',documentId:latest.doc.id})
  const loose=join(older.workspace.folder,'单独打开.md')
  writeFileSync(loose,'')
  app.library.open({path:loose}).attach(randomUUID())
  const source=await draft(app), lookups=[]
  app.bridge.preferredThread=async ids=>{lookups.push(ids);return {id:chats[0]}}
  const entry=(await recent(app,source)).find(f=>f.name===latest.workspace.name)
  await open(app,source,entry.key)
  assert.deepEqual(lookups,[[chats[1],chats[0]]])
  assert.equal(app.current,older)
  assert.equal(app.current.doc.id,latest.doc.id)
  assert.equal(app.current.doc.name,'正文.md')
  assert.equal(new URL(events.at(-1).url).pathname,'/'+chats[0])
  assert.equal(source.task.data.current,chats[2])
  assert.equal(chats.length,3)
})

test('all tasks creates exactly one replacement in the destination project when all chats are archived',async t=>{
  const {app,chats,events,restart}=setup(t)
  const target=await draft(app)
  await app.request(target,'create',{name:'第二篇.md',documentId:target.doc.id})
  await app.request(target,'session',{action:'new'})
  const archived=chats.slice(), source=await draft(app)
  const project={id:randomUUID(),path:target.workspace.folder,name:'目标工程'}
  const create=app.bridge.create, requests=[],lookups=[]
  app.bridge.projects=async()=>[project]
  app.bridge.create=async request=>{requests.push(request);return create(request)}
  app.bridge.preferredThread=async ids=>{
    lookups.push(ids)
    if (ids.every(id=>archived.includes(id))) return {allArchived:true}
  }
  const entry=(await tasks(app,source)).find(f=>f.name===target.workspace.name)
  await open(app,source,entry.key)
  assert.deepEqual(lookups,[[archived[1],archived[0]]])
  assert.equal(requests[0].project.id,project.id)
  assert.equal(app.current,target)
  assert.equal(target.doc.name,'第二篇.md')
  assert.equal(new URL(events.at(-1).url).pathname,'/'+chats[3])
  assert.deepEqual(target.task.data.sessions.map(s=>s.id),[chats[3],chats[1],chats[0]])
  assert.equal(source.task.data.current,chats[2])
  const next=await restart()
  await next.command({action:'bindFolder',docId:next.resolveView(source.key).task.id,path:target.workspace.folder})
  assert.equal(next.current.task.data.current,chats[3])
  assert.equal(next.current.doc.id,target.doc.id)
  assert.equal(requests.length,1)
  assert.equal(lookups.length,2)
})

test('switching reuses an active historical chat, and a failed lookup keeps it selected',async t=>{
  const {app,chats}=setup(t)
  const target=await draft(app)
  await app.request(target,'session',{action:'new'})
  const source=await draft(app)
  const entry=(await tasks(app,source)).find(f=>f.name===target.workspace.name)
  app.bridge.preferredThread=async ids=>({id:ids[1]})
  await open(app,source,entry.key)
  assert.equal(target.task.data.current,chats[0])
  app.bridge.preferredThread=async ()=>{throw Error('暂时无法读取归档状态')}
  await open(app,source,entry.key)
  assert.equal(target.task.data.current,chats[0])
  assert.equal(chats.length,3)
})

test('a late archive result cannot create a chat after a newer task switch',async t=>{
  const {app,chats,events}=setup(t)
  const target=await draft(app), other=await draft(app), source=await draft(app)
  const list=await recent(app,source)
  const pending=Promise.withResolvers()
  app.bridge.preferredThread=async ids=>ids.includes(chats[0]) ? pending.promise : undefined
  const late=open(app,source,list.find(f=>f.name===target.workspace.name).key)
  await open(app,source,list.find(f=>f.name===other.workspace.name).key)
  pending.resolve({allArchived:true})
  await assert.rejects(late,{status:409})
  assert.equal(app.current,other)
  assert.equal(events.filter(e=>e.event==='openWorkbench').length,1)
  assert.equal(chats.length,3)
})

test('an all-tasks key cannot remove a matching recent folder',async t=>{
  const {app}=setup(t)
  const target=await draft(app), source=await draft(app)
  const before=await recent(app,source)
  assert(before.some(f=>f.name===target.workspace.name))
  const choice=(await tasks(app,source)).find(f=>f.name===target.workspace.name)
  const body={documentId:source.doc.id,folderKey:choice.key}
  await assert.rejects(app.request(source,'removerecent',body),{status:409})
  assert.deepEqual(await recent(app,source),before)
})

test('removing a recent via all tasks updates the five available actions without hiding any task',async t=>{
  const {app}=setup(t)
  const oldest=await draft(app)
  for (let i=0;i<4;i++) await draft(app)
  const source=await draft(app)
  const before=await tasks(app,source), visible=await recent(app,source)
  const recentKeys=items=>items.filter(f=>f.recentKey).map(f=>f.recentKey)
  assert.equal(before.length,6)
  assert.equal(visible.length,5)
  assert.deepEqual(recentKeys(before),visible.map(f=>f.key))
  assert.equal(before.find(f=>f.name===oldest.workspace.name).recentKey,undefined)
  const choice=before.find(f=>f.name===visible[1].name)
  const remove=folderKey=>app.request(source,'removerecent',{documentId:source.doc.id,folderKey,fromTasks:true})
  await assert.rejects(remove(choice.key),{status:409})
  const {folders}=await remove(choice.recentKey)
  assert.deepEqual(folders.map(f=>f.key),before.map(f=>f.key))
  assert.equal(folders.find(f=>f.key===choice.key).recentKey,undefined)
  assert(folders.find(f=>f.name===oldest.workspace.name).recentKey)
  assert.deepEqual(recentKeys(folders),(await recent(app,source)).map(f=>f.key))
  await assert.rejects(remove(choice.recentKey),{status:409})
  assert.deepEqual(await tasks(app,source),folders)
  assert.equal(app.current,source)
})

test('removing a folder from recents leaves it available under all tasks after restart',async t=>{
  const {app,restart}=setup(t)
  const target=await draft(app), source=await draft(app)
  const owner=target.task
  app.library.select(owner,{...owner.workspace,removedAt:owner.workspace.openOrder})
  const next=await restart(), view=next.resolveView(source.key)
  const choice=(await tasks(next,view)).find(f=>f.name===target.workspace.name)
  assert(choice)
  assert(!(await recent(next,view)).some(f=>f.name===choice.name))
  await open(next,view,choice.key)
  assert.equal(next.current.task.data.current,target.task.data.current)
  assert.equal((await recent(next,view))[0].name,choice.name)
})

test('removing the current task hides it across edits and reloads until the original chat reopens it',async t=>{
  const {app,restart,events,chats}=setup(t)
  const view=await draft(app), threadId=view.task.data.current
  const {id,name,path}=view.doc
  await app.request(view,'save',{documentId:id,version:app.state(view).version,text:'原稿'})
  view.doc.suggest(view.doc.synced,[{before:'原稿',after:'待审稿'}])
  const [choice]=await tasks(app,view)
  assert.deepEqual((await removeTask(app,view,choice.key)).folders,[])
  assert.deepEqual(await recent(app,view),[])
  assert.equal(app.current,view)
  assert.equal(view.doc.id,id)
  assert.equal(view.task.data.current,threadId)
  assert.equal(events.length,0)
  await app.request(view,'create',{documentId:id,name:'提纲.md'})
  await app.request(view,'select',{documentId:view.doc.id,name})
  const next=await restart(), restored=next.resolveView(view.key)
  assert.deepEqual(await tasks(next,restored),[])
  assert.deepEqual(await recent(next,restored),[])
  assert.equal(readFileSync(path,'utf8'),'原稿')
  assert.deepEqual(next.state(restored).suggestions.map(s=>s.after),['待审稿'])
  await next.fromThread({action:'open',threadId})
  assert.equal(next.current,restored)
  assert.equal(restored.doc.id,id)
  assert.equal(restored.task.data.current,threadId)
  assert.deepEqual(chats,[threadId])
  assert.deepEqual((await tasks(next,restored)).map(f=>f.name),[choice.name])
  assert.deepEqual((await recent(next,restored)).map(f=>f.name),[choice.name])
})

test('task removal requires a live all-tasks key for this page and keeps the folder picker binding',async t=>{
  const {app,chats,events}=setup(t)
  const target=await draft(app), source=await draft(app)
  const choice=(await tasks(app,source)).find(f=>!f.current)
  await assert.rejects(removeTask(app,target,choice.key),{status:409})
  await assert.rejects(removeTask(app,source,choice.recentKey),{status:409})
  await app.request(source,'removerecent',{documentId:source.doc.id,folderKey:choice.recentKey})
  const {folders}=await removeTask(app,source,choice.key)
  assert.deepEqual(folders.map(f=>f.name),[source.workspace.name])
  assert.deepEqual((await tasks(app,target)).map(f=>f.name),[source.workspace.name])
  await assert.rejects(removeTask(app,source,choice.key),{status:409})
  await assert.rejects(open(app,source,choice.key),{status:409})
  assert.equal(app.current,source)
  assert.equal(events.length,0)
  await app.command({action:'bindFolder',docId:source.task.id,path:target.workspace.folder})
  assert.equal(app.current,target)
  assert.equal(target.task.data.current,chats[0])
  assert.equal(chats.length,2)
  assert.equal((await tasks(app,source))[0].name,choice.name)
  assert.equal((await recent(app,source))[0].name,choice.name)
})

test('all tasks deduplicates bindings by folder, distinguishes namesakes and excludes loose files',async t=>{
  const {app,root}=setup(t)
  for (const parent of ['春天','夏天']) {
    const path=join(root,parent,'旅行')
    mkdirSync(path,{recursive:true})
    await draft(app)
    await bind(app,path)
  }
  // Legacy libraries can have two chats bound to the same directory.
  const preferred=await draft(app)
  preferred.workspace.bind(join(root,'春天','旅行'))
  preferred.workspace.recordOpen(++app.openOrder)
  const path=join(root,'单篇.md')
  writeFileSync(path,'')
  await app.command({action:'open',path})
  const source=app.current
  assert(!source.workspace.bound)
  const all=await tasks(app,source)
  assert(!all.some(f=>f.current || f.name===source.workspace.name))
  const trips=all.filter(f=>f.name==='旅行')
  assert.deepEqual(trips.map(f=>f.parent).sort(),['夏天','春天'])
  assert.notEqual(trips[0].key,trips[1].key)
  await open(app,source,trips.find(f=>f.parent==='春天').key)
  assert.equal(app.current.task.data.current,preferred.task.data.current)
})

test('all task choices are scoped to the page and rechecked against missing or symlinked folders',async t=>{
  const {app,root,events}=setup(t)
  const target=await draft(app), other=await draft(app), source=await draft(app)
  const folder=target.workspace.folder
  const all=await tasks(app,source), choice=all.find(f=>f.name===target.workspace.name)
  await assert.rejects(open(app,other,choice.key),{status:409})
  await assert.rejects(open(app,source,folder),{status:409})
  await assert.rejects(app.request(source,'switchfolder',{documentId:other.doc.id,folderKey:choice.key}),{status:409})
  await open(app,source,all.find(f=>f.current).key)
  const moved=join(root,'已移走')
  renameSync(folder,moved)
  for (const linked of [false,true]) {
    if (linked) symlinkSync(moved,folder)
    assert(!(await tasks(app,source)).some(f=>f.name===choice.name))
    await assert.rejects(open(app,source,choice.key),{status:409})
  }
  assert.equal(app.current,source)
  assert.equal(events.length,0)
})
