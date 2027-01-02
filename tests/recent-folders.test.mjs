import {folderChoice,linkFolder} from '../service/recent-folders.mjs'
import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'
import { bind, decideFolder, openDraft } from './folder-actions.mjs'

test('a failed page identity check never walks the workbench',()=>{
  const visits=[]
  const view=new Proxy({workspace:{}},{
    get(target,key){ visits.push('get'); return Reflect.get(target,key) },
    ownKeys(target){ visits.push('ownKeys'); return Reflect.ownKeys(target) },
    getOwnPropertyDescriptor(target,key){ visits.push('descriptor'); return Reflect.getOwnPropertyDescriptor(target,key) }
  })
  const sidebar=Object.create(view)
  assert.throws(()=>assert.equal(sidebar,view),{code:'ERR_ASSERTION',actual:false,expected:true})
  assert.deepEqual(visits,[])
})

async function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-recent-')))
  const home=join(root,'profile'), events=[], created=[], checked=[]
  const bridge={
    async rebind(request,commit){ commit() },
    async create(){ const id=randomUUID(); created.push(id); return id },
    async checkOrdinary(id){ checked.push(id) },
    async ordinaryProject(){ return undefined },
    async verify({threadId}){ assert(created.includes(threadId)); checked.push(threadId) },
    async read(){return {turns:[],busy:false}},
    async close(){}
  }
  let app,server
  const stop=async()=>{
    if (server) await new Promise(resolve=>{ server.close(resolve); server.closeAllConnections() })
    await app?.close()
  }
  async function restart() {
    await stop()
    app=new Workbench({home,bridge,notify:event=>events.push(event)})
    server=await serve(app)
    server.maxRequestsPerSocket=1
    return app
  }
  t.after(async()=>{await stop();rmSync(root,{recursive:true,force:true})})
  return {app:await restart(),root,restart,events,created,checked}
}
async function draft(app) {
  await app.command({action:'newDraft'})
  return app.current
}
async function folders(app,v=app.current) {
  return (await app.request(v,'folders',{documentId:v.doc.id})).folders
}
const select=async(app,v,item)=>linkFolder(app,v,folderChoice(app,v,{documentId:v.doc.id,folderKey:item.key}).folder)
const pick=(app,v,path)=>app.command({action:'bindFolder',docId:v.task.id,path})
const post=(url,route,body)=>fetch(url+route,{method:'POST',headers:{
  Origin:new URL(url).origin,'Content-Type':'application/json'},body:JSON.stringify(body)})

test('a recent task restores its nested file without adding a separate task or chat',async t=>{
  const {app,created,restart}=await setup(t)
  const original=await draft(app)
  const folder=original.workspace.folder
  mkdirSync(join(folder,'项目'))
  writeFileSync(join(folder,'项目',original.doc.name),'项目正文')
  const listing=await (await post(original.url,'documents',{documentId:original.doc.id})).json()
  const child=await (await post(original.url,'select',{documentId:original.doc.id,
    name:original.doc.name,directoryKey:listing.directories[0].key})).json()
  assert.equal(child.directory,'项目')
  const second=await draft(app)
  const next=await restart()
  const other=next.resolveView(second.key)
  const menu=await folders(next,other)
  assert.equal(menu.length,2)
  await select(next,other,menu.find(row=>row.name===original.workspace.name))
  assert.equal(next.current.workspace.folder,folder)
  assert.equal(next.current.doc.id,child.id)
  assert.equal(next.state(next.current).text,'项目正文')
  assert.equal(next.current.task.data.current,original.task.data.current)
  assert.equal(created.length,2)
})

test('cancel leaves an empty destination untouched and the original chat and document active',async t=>{
  const {app,root,events,created}=await setup(t)
  const source=await draft(app), folder=join(root,'新项目')
  mkdirSync(folder)
  const old=source.workspace.folder, id=source.doc.id, chat=source.task.data.current
  const {confirmation}=await pick(app,source,folder)
  assert.equal(confirmation.from,source.workspace.name)
  assert.equal(confirmation.to,'新项目')
  assert.deepEqual(readdirSync(folder),[])
  assert.equal(source.workspace.folder,old)
  await decideFolder(app,confirmation,'cancel')
  await assert.rejects(decideFolder(app,confirmation,'rebind'),{status:409})
  assert.deepEqual(readdirSync(folder),[])
  assert.equal(app.current,source)
  assert.equal(source.task.data.current,chat)
  assert.equal(source.doc.id,id)
  assert.equal(created.length,1)
  assert.equal(events.length,0)
  assert.equal(app.library.folderOwners().has(folder),false)
})

test('new chat opens only the destination, keeping the original ordinary chat, document and materials',async t=>{
  const {app,root,events,created,restart}=await setup(t)
  const original=randomUUID()
  await openDraft(app,original)
  const source=app.current, old=source.workspace.folder
  await app.request(source,'create',{documentId:source.doc.id,name:'原稿'})
  const id=source.doc.id
  mkdirSync(join(old,'assets'))
  writeFileSync(join(old,'assets','素材.txt'),'原素材')
  const folder=join(root,'新项目')
  mkdirSync(folder)
  writeFileSync(join(folder,'提纲.md'),'新项目提纲')
  const {confirmation}=await pick(app,source,folder)
  assert.equal(created.length,0)
  await decideFolder(app,confirmation,'new')
  const target=app.current
  assert.equal(created.length,1)
  assert.equal(new URL(events.at(-1).url).pathname,'/'+created[0])
  assert.equal(events.at(-1).browserUrl,target.url)
  assert.notEqual(target.url,source.url)
  assert.equal(target.workspace.folder,folder)
  assert.equal(target.workspace.bound,true)
  assert.equal(target.doc.name,'提纲.md')
  assert.equal(app.state(target).text,'新项目提纲')
  assert.equal(source.workspace.folder,old)
  assert.equal(source.task.data.current,original)
  assert.equal(source.doc.id,id)
  assert.equal(app.list().drafts.length,1)
  assert.deepEqual(readdirSync(folder),['提纲.md'])
  assert.equal(readFileSync(join(old,'assets','素材.txt'),'utf8'),'原素材')
  const next=await restart()
  await next.fromThread({action:'open',threadId:original})
  assert.equal(next.current.doc.id,id)
  assert.equal(next.current.workspace.folder,old)
  await pick(next,next.current,folder)
  assert.equal(next.current.task.data.current,created[0])
  assert.equal(next.current.doc.id,target.doc.id)
  assert.equal(created.length,1)
})

test('only an explicit rebind moves the active chat and creates a document when necessary',async t=>{
  const {app,root,created,events}=await setup(t)
  const source=await draft(app), old=source.workspace.folder, original=source.doc.path
  const folder=join(root,'新项目')
  mkdirSync(folder)
  const {confirmation}=await pick(app,source,folder)
  await decideFolder(app,confirmation,'rebind')
  assert.equal(app.current,source)
  assert.equal(source.task.data.current,created[0])
  assert.equal(created.length,1)
  assert.equal(events.length,0)
  assert.equal(source.workspace.folder,folder)
  assert.deepEqual(readdirSync(folder),['未命名.md'])
  assert.equal(readFileSync(original,'utf8'),'')
  assert.equal(app.library.folderOwners().has(old),false)
  assert.equal(app.library.folderOwners().get(folder).id,source.task.id)
})

test('a stale confirmation cannot move another document or create a chat',async t=>{
  const {app,root,created}=await setup(t)
  const source=await draft(app), old=source.workspace.folder, folder=join(root,'新项目')
  mkdirSync(folder)
  const {confirmation}=await pick(app,source,folder)
  await app.request(source,'create',{documentId:source.doc.id,name:'另一篇'})
  await assert.rejects(decideFolder(app,confirmation,'new'),{status:409})
  assert.equal(source.workspace.folder,old)
  assert.deepEqual(readdirSync(folder),[])
  assert.equal(created.length,1)
})

test('a failed new chat never falls back to moving the current chat',async t=>{
  const {app,root,events,created}=await setup(t)
  const source=await draft(app), old=source.workspace.folder, folder=join(root,'新项目')
  mkdirSync(folder)
  writeFileSync(join(folder,'文档.md'),'保留')
  const {confirmation}=await pick(app,source,folder)
  app.bridge.create=async()=>{throw Error('Codex 不可用')}
  await assert.rejects(decideFolder(app,confirmation,'new'),{status:503})
  assert.equal(app.current,source)
  assert.equal(source.workspace.folder,old)
  assert.equal(source.task.data.current,created[0])
  assert.equal(readFileSync(join(folder,'文档.md'),'utf8'),'保留')
  assert.equal(events.length,0)
  assert((await pick(app,source,folder)).confirmation)
})

test('picking a folder from a single-file chat with no prior folder binding requires no decision',async t=>{
  const {app,root,created}=await setup(t)
  const path=join(root,'单篇.md'), folder=join(root,'项目')
  writeFileSync(path,'')
  mkdirSync(folder)
  await app.command({action:'open',path})
  const source=app.current
  assert.equal(source.workspace.bound,false)
  assert.equal((await pick(app,source,folder)).confirmation,undefined)
  assert.equal(source.workspace.folder,folder)
  assert.equal(source.task.data.current,created[0])
  assert.equal(created.length,1)
})

test('the workbench header resolves the current project before the folder menu opens',async t=>{
  const {app,root}=await setup(t)
  const project=join(root,'02_forma_artifacts'), folder=join(project,'草稿箱','面试')
  mkdirSync(folder,{recursive:true})
  const view=await draft(app)
  assert.equal(app.state(view).folderParent,'本机草稿箱')
  let calls=0
  app.bridge.projects=async()=>{ calls++;return [{id:'p',name:'成果',path:project}] }
  await bind(app,folder)
  const before=calls
  const state=await (await fetch(view.url+'state')).json()
  assert.equal(state.folderParent,'02_forma_artifacts/草稿箱')
  assert.equal(state.folder,'面试')
  assert(!JSON.stringify(state).includes(root))
  assert.equal(app.state(view).folderParent,state.folderParent)
  assert.equal(calls,before)
  assert.equal((await folders(app)).find(f=>f.current).parent,state.folderParent)
})

test('task labels start at the closest real Codex root, including secondary roots and aliases',async t=>{
  const {app,root,events}=await setup(t)
  const outer=join(root,'外层'), project=join(outer,'01_forma'), alias=join(root,'别名')
  for (const dir of [project,join(project,'草稿箱','面试'),join(outer,'01_forma_copy','面试')]) {
    mkdirSync(dir,{recursive:true})
    await draft(app)
    await bind(app,dir)
  }
  symlinkSync(project,alias)
  const local=await draft(app)
  let calls=0
  app.bridge.projects=async options=>{
    calls++
    return options?.allRoots ? [{id:'a',path:outer},{id:'b',name:'自定义标题',path:alias}] : []
  }
  const before=events.length
  const menu=await folders(app)
  assert.deepEqual(menu.map(f=>[f.parent,f.name]),[
    ['本机草稿箱',local.workspace.name],['外层/01_forma_copy','面试'],
    ['01_forma/草稿箱','面试'],[undefined,'01_forma']
  ])
  assert(!JSON.stringify(menu).includes(root))
  assert.deepEqual(await folders(app),menu)
  assert.equal(calls,1)
  assert.equal(events.length,before)
  assert.equal(app.current,local)
})

test('unavailable Codex preserves usable parent labels without exposing absolute paths',async t=>{
  const {app,root}=await setup(t)
  const dir=join(root,'工作资料','评审')
  mkdirSync(dir,{recursive:true})
  await draft(app)
  await bind(app,dir)
  await draft(app)
  app.bridge.projects=async()=>{throw Error('离线')}
  const menu=await folders(app)
  assert.equal(menu[1].parent,'工作资料')
  assert(!JSON.stringify(menu).includes(root))
  await select(app,app.current,menu[1])
  assert.equal(app.current.workspace.folder,dir)
})

test('only five distinct, explicitly opened folders appear, including drafts and excluding loose files',async t=>{
  const {app,root,restart}=await setup(t)
  const views=[]
  for(let i=0;i<7;i++) views.push(await draft(app))
  const current=views[6], original=views[0]
  const expected=views.slice(-5).reverse().map(v=>v.workspace.name)
  const items=await folders(app)
  assert.deepEqual(items.map(item=>item.name),expected)
  assert.equal(items.filter(item=>item.current).length,1)
  assert.equal(items[0].current,true)
  app.visible(original)
  app.state(original)
  const path=join(root,'单独打开.md')
  writeFileSync(path,'')
  await app.command({action:'open',path})
  assert.equal(app.current.workspace.bound,false)
  assert.deepEqual((await folders(app)).map(item=>item.name),expected)
  const next=await restart()
  const source=next.resolveView(current.key)
  next.visible(next.resolveView(original.key))
  assert.deepEqual(await folders(next,source),items)
})

test('a recent selection waits for a manual chat choice, preserving the original view',async t=>{
  const {app,root,restart,events,created,checked}=await setup(t)
  const shared=join(root,'论文')
  mkdirSync(shared)
  writeFileSync(join(shared,'A.md'),'第一篇')
  writeFileSync(join(shared,'B.md'),'第二篇')
  const first=await draft(app)
  await bind(app,shared)
  const ordinary=randomUUID()
  await openDraft(app,ordinary)
  const target=app.current
  // Simulate the second binding left by an older version of the picker.
  target.workspace.bind(shared)
  target.workspace.recordOpen(++app.openOrder)
  await app.request(target,'select',{name:'B.md',documentId:target.doc.id})
  const source=await draft(app)
  const next=await restart()
  const payload={documentId:source.doc.id}
  const menu=await (await post(source.url,'folders',payload)).json()
  assert(!JSON.stringify(menu).includes(root))
  assert(!JSON.stringify(menu).includes(ordinary))
  assert(!JSON.stringify(menu).includes(target.key))
  assert.equal(menu.folders.filter(f=>f.name==='论文').length,1)
  const folderKey=menu.folders.find(f=>f.name==='论文').key
  events.length=0
  const result=await post(source.url,'switchfolder',{...payload,folderKey})
  const {state}=await result.json()
  assert.equal(state.id,source.doc.id)
  assert.equal(state.session.currentId,source.task.data.current)
  assert.equal(events.length,0)
  const manual=await post(source.url,'session',{documentId:state.id,listingId:state.listingId,currentId:state.session.currentId,action:'restore',threadId:ordinary})
  assert.equal(manual.status,200)
  const event=events.at(-1)
  assert.equal(event.event,'openWorkbench')
  assert.equal(new URL(event.url).pathname,'/'+ordinary)
  assert.equal(new URL(event.url).searchParams.get('browserUrl'),target.url)
  assert.equal(event.docId,target.doc.id)
  assert.equal(next.current.doc.name,'B.md')
  assert.equal(next.state(next.current).text,'第二篇')
  assert.equal((await folders(next))[0].name,'论文')
  assert(checked.includes(ordinary))
  const old=next.resolveView(source.key)
  assert.equal(old.doc.id,source.doc.id)
  assert.equal(old.workspace.folder,source.workspace.folder)
  assert.equal(old.task.data.current,source.task.data.current)
  assert.equal(old.listing.folder,shared)
  const selected=await next.fromThread({action:'documents',threadId:source.task.data.current})
  assert.equal(selected.folder,'论文')
  assert(selected.documents.every(item=>!item.current))
  await next.fromThread({action:'open',threadId:source.task.data.current})
  assert.equal(new URL(events.at(-1).url).pathname,'/'+source.task.data.current)
  assert.equal(events.at(-1).browserUrl,source.url)
  const reopened=next.resolveView(source.key)
  assert.equal(reopened.listing.folder,shared)
  assert.equal(reopened.doc.id,source.doc.id)
  await next.pageRequest(reopened,source.key,'session',{documentId:reopened.doc.id,
    currentId:source.task.data.current,threadId:ordinary,action:'restore',listingId:state.listingId})
  assert.equal(new URL(events.at(-1).url).pathname,'/'+ordinary)
  assert.equal(next.current.doc.name,'B.md')
  assert.equal(old.workspace.folder,source.workspace.folder)
  assert.equal(created.length,2)
})

test('the native picker restores a folder outside the five recent choices after restart',async t=>{
  const {app,root,events,restart,created}=await setup(t)
  const folder=join(root,'旧任务')
  mkdirSync(folder)
  writeFileSync(join(folder,'A.md'),'提纲')
  writeFileSync(join(folder,'B.md'),'正文')
  const target=await draft(app)
  const chat=target.task.data.current
  await bind(app,folder)
  assert.equal(app.current.task.data.current,chat)
  await app.request(target,'select',{name:'B.md',documentId:target.doc.id})
  for (let i=0;i<4;i++) await draft(app)
  const source=await draft(app)
  const next=await restart(), view=next.resolveView(source.key)
  assert(!(await folders(next,view)).some(f=>f.name==='旧任务'))
  await pick(next,view,folder)
  assert.equal(next.current.doc.id,target.doc.id)
  assert.equal(next.current.doc.name,'B.md')
  assert.equal(new URL(events.at(-1).url).pathname,'/'+chat)
  assert.equal(events.at(-1).browserUrl,target.url)
  assert.equal(view.workspace.folder,source.workspace.folder)
  assert.equal(view.task.data.current,source.task.data.current)
  assert.equal(created.length,6)
  assert.equal((await folders(next))[0].name,'旧任务')
})

test('an unavailable chat remains attached to its folder through either entry point',async t=>{
  const {app,restart,events,created}=await setup(t)
  const target=await draft(app), source=await draft(app)
  const next=await restart(), view=next.resolveView(source.key)
  next.bridge.verify=async()=>{throw Error('Codex 不可用')}
  const choice=(await folders(next,view)).find(item=>item.name===target.workspace.name)
  for (const open of [()=>pick(next,view,target.workspace.folder),()=>select(next,view,choice)]) {
    await open()
    assert.equal(next.current.task.data.current,target.task.data.current)
    assert.equal(next.current.doc.id,target.doc.id)
    assert.equal(events.at(-1).url,target.url)
    assert.equal(view.workspace.folder,source.workspace.folder)
    assert.equal(view.task.data.current,source.task.data.current)
  }
  assert.equal(created.length,2)
})

test('no arbitrary path, stale choice, missing file or current-folder click can launch or rebind a task',async t=>{
  const {app,events,created}=await setup(t)
  const target=await draft(app), source=await draft(app)
  const [current,other]=await folders(app)
  await select(app,source,current)
  await assert.rejects(select(app,source,{key:target.workspace.folder}),{status:409})
  await assert.rejects(select(app,source,(await folders(app,target))[1]),{status:409})
  await app.request(target,'renamefolder',{documentId:target.doc.id,previous:target.workspace.name,name:'已改名'})
  await assert.rejects(select(app,source,other),{status:409})
  const renamed=(await folders(app,source)).find(item=>item.name==='已改名')
  unlinkSync(target.doc.path)
  await assert.rejects(select(app,source,renamed),/找不到/)
  const original=source.workspace.folder
  await assert.rejects(pick(app,source,target.workspace.folder),/找不到/)
  assert.equal(source.workspace.folder,original)
  assert.equal(events.filter(event=>event.event==='openWorkbench').length,0)
  assert.equal(app.current,source)
  assert.equal(created.length,2)
})

test('offline folders stay in recent order without creating a chat, and duplicates have parent labels',async t=>{
  const {app,events,root,created,restart}=await setup(t)
  for (const parent of ['春天','夏天']) {
    await draft(app)
    const path=join(root,parent,'旅行')
    mkdirSync(path,{recursive:true})
    await bind(app,path)
  }
  const create=app.bridge.create
  app.bridge.create=async()=>{ throw Error('Codex 不可用') }
  const offline=await draft(app)
  app.bridge.create=create
  const source=await draft(app)
  const menu=await folders(app)
  assert.deepEqual(menu.map(item=>item.name),[source.workspace.name,offline.workspace.name,'旅行','旅行'])
  assert.deepEqual(menu.slice(2).map(item=>item.parent),['夏天','春天'])
  assert.notEqual(menu[2].key,menu[3].key)
  const chat=source.task.data.current
  const original=source.workspace.folder
  const result=await select(app,source,menu[1])
  assert.deepEqual(result,{ok:true})
  assert.equal(events.at(-1).event,'confirmFolder')
  assert.equal(source.workspace.folder,original)
  await decideFolder(app,events.at(-1).confirmation,'rebind')
  assert.equal(app.current,source)
  assert.equal(source.workspace.folder,offline.workspace.folder)
  assert.equal(source.task.data.current,chat)
  assert.equal(source.doc.id,offline.doc.id)
  assert.equal(events.filter(e=>e.event==='openWorkbench').length,0)
  assert.equal(created.length,3)
  const next=await restart()
  const view=next.resolveView(source.key)
  assert.equal(view.task.data.current,chat)
  assert.equal(view.doc.id,offline.doc.id)
  assert.equal((await folders(next,view))[0].name,offline.workspace.name)
})

test('rebind resolves the nearest project, keeps the original conversation and can reconnect after restart',async t=>{
  const {app,root,created,restart}=await setup(t)
  const source=await draft(app), chat=source.task.data.current, key=source.key
  const project={id:'nested',path:join(root,'B')}, folder=join(project.path,'稿件')
  mkdirSync(folder,{recursive:true})
  writeFileSync(join(folder,'正文.md'),'正文')
  source.task.data.sessions[0].seen.push('first-turn')
  app.bridge.projects=async()=>[{id:'outer',path:root},project]
  let called=false
  app.bridge.rebind=async(request,commit)=>{
    assert.equal(request.session.id,chat)
    assert.deepEqual(request.project,project)
    assert.equal(request.folder,folder)
    assert.notEqual(source.workspace.folder,folder)
    called=true
    commit()
  }
  await bind(app,folder)
  assert(called)
  assert.deepEqual(created,[chat])
  assert.equal(source.key,key)
  assert.equal(source.workspace.folder,folder)
  assert.deepEqual(source.task.data.sessions[0].seen,['first-turn'])
  const next=await restart()
  let check
  next.bridge.verify=async request=>{check=request}
  await next.fromThread({action:'open',threadId:chat})
  assert.deepEqual(check.project,project)
  assert.equal(check.projectTag,false)
  assert.equal(next.current.key,key)
  assert.equal(next.current.doc.name,'正文.md')
})

test('lookup and writer failures leave the folder, recent order and destination files untouched',async t=>{
  const {app,root,created}=await setup(t)
  const source=await draft(app), old=source.workspace.folder, folder=join(root,'B')
  mkdirSync(folder)
  const index=readFileSync(app.library.indexPath,'utf8')
  app.bridge.projects=async()=>{throw Error('offline')}
  await assert.rejects(bind(app,folder),/保留原文件夹关联/)
  app.bridge.projects=async()=>[]
  for (const code of ['BUSY','UNCONFIRMED','UNAVAILABLE']) {
    app.bridge.rebind=async()=>{throw Object.assign(Error('internal detail'),{code})}
    await assert.rejects(bind(app,folder),code==='BUSY'?/正在使用/:code==='UNCONFIRMED'?/无法确认/:/保留原文件夹关联/)
    assert.equal(source.connecting,false)
    assert.equal(source.workspace.folder,old)
    assert.equal(source.task.data.current,created[0])
    assert.equal(readFileSync(app.library.indexPath,'utf8'),index)
    assert.deepEqual(readdirSync(folder),[])
  }
})

test('a local index failure restores the old project, private copy and saved binding without leaving an untitled file',async t=>{
  const {app,root,restart}=await setup(t)
  const source=await draft(app),old=source.workspace.folder,folder=join(root,'B')
  mkdirSync(folder)
  app.bridge.projects=async()=>[{id:'b',path:folder}]
  const before=()=>[app.library.indexPath,source.task.metadata,join(source.task.cwd,'current.md')].map(file=>readFileSync(file,'utf8'))
  const expected=before(), chat=source.task.data.current
  const select=app.library.select
  app.library.select=()=>{throw Error('simulated disk failure')}
  await assert.rejects(bind(app,folder),/保留原文件夹关联/)
  app.library.select=select
  assert.deepEqual(before(),expected)
  assert.deepEqual(readdirSync(folder),[])
  assert.equal(source.workspace.folder,old)
  const next=await restart()
  await next.fromThread({action:'open',threadId:chat})
  assert.equal(next.current.workspace.folder,old)
  assert.equal(next.current.task.data.sessions[0].project,undefined)
})

test('a newer task opened during migration prevents a stale commit',async t=>{
  const {app,root}=await setup(t)
  const source=await draft(app), old=source.workspace.folder, folder=join(root,'B')
  mkdirSync(folder)
  const waiting=Promise.withResolvers(),go=Promise.withResolvers()
  app.bridge.rebind=async(request,commit)=>{waiting.resolve();await go.promise;commit()}
  const pending=bind(app,folder)
  await waiting.promise
  const newer=await draft(app)
  go.resolve()
  await assert.rejects(pending,{status:409})
  assert.equal(app.current,newer)
  assert.equal(source.workspace.folder,old)
  assert.deepEqual(readdirSync(folder),[])
})

test('pending desktop verification survives a restart and ignores a result for a previous binding',async t=>{
  const {app,root,restart}=await setup(t)
  const v=await draft(app)
  const threadId=v.task.data.current
  const a=join(root,'第一项'), b=join(root,'第二项')
  mkdirSync(a)
  mkdirSync(b)
  const bridge=app.bridge
  bridge.projects=async()=>[a,b].map((path,i)=>({id:String(i),path,name:String(i)}))
  bridge.rebind=async({session,project},commit)=>commit({
    project,desktop:{previousProjectId:null,pending:{from:session.project?.path||root,turnId:'before'}}
  })
  const wait=Promise.withResolvers()
  bridge.directoryStatus=()=>wait.promise
  await bind(app,a)
  app.poll()
  await bind(app,b)
  wait.resolve('verified')
  await new Promise(resolve=>setImmediate(resolve))
  assert(v.task.data.sessions[0].desktop.pending)
  const next=await restart()
  const view=next.resolveView(v.key)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(view.task.data.current,threadId)
  assert.equal(view.workspace.folder,b)
  const session=view.task.data.sessions[0]
  assert.equal(session.desktop.pending.from,a)
  let status='mismatch', checks=0
  bridge.directoryStatus=async s=>{
    assert.equal(s.id,threadId)
    checks++
    return status
  }
  next.poll()
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(next.state(view).notice,/工作目录/)
  assert.equal(view.workspace.folder,b)
  status='verified'
  view.directoryCheck.next=0
  next.poll()
  await new Promise(resolve=>setImmediate(resolve))
  assert(!next.state(view).notice?.includes('工作目录'))
  assert.equal(session.desktop.pending,undefined)
  assert.equal(JSON.parse(readFileSync(view.task.metadata)).sessions[0].desktop.pending,undefined)
  next.poll()
  assert.equal(checks,2)
})

for (const connected of [true,false]) test('folder and document browsing preserves '+(connected?'A':'no conversation')+' until B is chosen',async t=>{
  const {app,root,events,created,checked}=await setup(t)
  const b=await draft(app), threadB=b.task.data.current
  const linked=b.workspace.folder, loose=join(root,'未关联')
  mkdirSync(loose)
  writeFileSync(join(linked,'关联.md'),'乙的正文')
  writeFileSync(join(loose,'独立.md'),'独立正文')
  if (!connected) app.bridge.create=async()=>{throw Error('离线')}
  const a=await draft(app)
  const original=a.doc, originalB=b.doc, threadA=a.task.data.current ?? null
  assert.equal(!!threadA,connected)
  const url=a.url
  const state=async()=> (await fetch(url+'state?visible=1')).json()
  const call=async(route,body={})=>{
    const {id,listingId}=await state()
    const res=await post(url,route,{documentId:id,listingId,...body})
    const data=await res.json()
    assert.equal(res.status,200,JSON.stringify(data))
    return data
  }
  const unchanged=async()=>{
    assert.equal((await state()).session.currentId,threadA)
    assert.equal(app.current,a)
    if (!connected) assert.equal(a.doc,original)
    else assert.equal(app.library.workbench(threadA).workspace.folder,app.resolveView(a.key).listing?.folder ?? a.workspace.folder)
    assert.equal(b.doc,originalB)
    assert.equal(created.length,connected ? 2 : 1)
    assert.deepEqual(checked,[])
    assert(!events.some(item=>item.event==='openWorkbench' || item.event==='confirmFolder'))
  }
  const pickLinked=async()=>{
    const before=await state()
    const {folders}=await call('tasks')
    const folderKey=folders.find(item=>item.name===b.workspace.name).key
    const result=await call('switchfolder',{folderKey})
    assert.equal(result.state.session.currentId,threadA)
    assert.equal(result.state.id,before.id)
    assert.equal(result.state.text,before.text)
    assert((await call('documents')).documents.some(d=>d.name==='关联.md'))
    await unchanged()
  }
  const pickLoose=async()=>{
    await call('choose')
    const {event,docId}=events.at(-1)
    assert.equal(event,'chooseFolder')
    await app.command({action:'browseFolder',docId,path:loose})
    assert.deepEqual((await call('documents')).documents.map(d=>d.name),['独立.md'])
    await unchanged()
  }
  await pickLinked()
  await pickLoose()
  await pickLinked()
  const linkedDoc=await call('select',{name:'关联.md'})
  assert.equal(linkedDoc.text,'乙的正文')
  await unchanged()
  await pickLoose()
  const unlinked=await call('select',{name:'独立.md'})
  assert.equal(unlinked.text,'独立正文')
  await unchanged()
  if (connected) {
    assert.equal(a.doc.path,join(loose,'独立.md'))
    assert(!unlinked.session.history.some(item=>item.id===threadB))
    await pickLinked()
  } else assert(unlinked.session.history.some(item=>item.id===threadB))
  await call('session',{action:'restore',currentId:threadA,threadId:threadB})
  assert.equal(app.current,b)
  assert.equal(events.at(-1).event,'openWorkbench')
  assert.equal(events.at(-1).browserUrl,b.url)
  assert.equal(b.doc,originalB)
})

test('returning to the source directory leaves the displayed document until an explicit selection and cancels a slow switch',async t=>{
  const {app,events}=await setup(t)
  const b=await draft(app), a=await draft(app)
  const key=a.key, original=a.doc, source=a.workspace.name
  const page=()=>app.resolveView(key)
  const request=(op,body={})=>app.pageRequest(page(),key,op,{documentId:page().doc.id,listingId:app.state(page()).listingId,...body})
  const browse=async task=>{
    const {folders}=await request('folders')
    return request('switchfolder',{folderKey:folders.find(f=>f.name===(task===a ? source : task.workspace.name)).key})
  }
  await browse(b)
  await request('select',{name:b.doc.name})
  const shown=page().doc
  assert.equal(shown.id,b.doc.id)
  const started=Promise.withResolvers(), finish=Promise.withResolvers()
  app.bridge.verify=async()=>{started.resolve();await finish.promise}
  const pending=request('session',{action:'restore',currentId:a.task.data.current,threadId:b.task.data.current})
  await started.promise
  const {state}=await browse(a)
  finish.resolve()
  await assert.rejects(pending,{status:409})
  assert.equal(state.id,shown.id)
  assert.equal(state.folder,a.workspace.name)
  assert.equal(app.current,a)
  assert.equal(events.length,0)
  assert.equal(state.folder,source)
  assert.equal(page().doc.id,shown.id)
  await browse(b)
  await browse(a)
  const selected=await request('select',{name:original.name,directoryKey:'root'})
  assert.equal(selected.id,original.id)
  assert.equal(selected.session.browsing,undefined)
  assert.equal(page(),a)
})

test('a Skill sidebar binds on folder choice, before selecting a document, and reopens the same task',async t=>{
  const {app,root,events,restart}=await setup(t)
  const threadId=randomUUID(), a=join(root,'甲','任务'), b=join(root,'乙','任务')
  for (const folder of [a,b]) {
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,'已有.md'),folder===a ? '甲' : '乙')
  }
  const cli=(action,body={})=>app.fromThread({threadId,action,...body})
  await cli('open')
  const {key,url}=app.current
  const page=()=>app.resolveView(key)
  const request=(op,body={})=>app.pageRequest(page(),key,op,{documentId:page().doc.id,listingId:app.state(page()).listingId,...body})
  const pick=async path=>{
    await request('choose')
    const {event,docId}=events.at(-1)
    assert.equal(event,'chooseFolder')
    await app.command({action:'browseFolder',docId,path})
  }
  assert.equal((await cli('documents')).bound,false)
  await pick(a)
  const first=await cli('documents')
  assert(first.bound && first.scope && first.empty)
  assert.equal(page().workspace.folder,a)
  assert.deepEqual(first.documents.map(d=>[d.name,d.current]),[['已有.md',false]])
  assert.equal((await cli('read',{scope:first.scope,name:'已有.md'})).text,'甲')
  const create={scope:first.scope,directories:['子目录'],documents:[{name:'子目录/新稿.md',create:true,text:'建议'}]}
  assert.equal((await cli('batch',create)).documents[0].added,1)
  assert.equal(readFileSync(join(a,'子目录/新稿.md'),'utf8'),'')
  assert(page().doc.empty)
  await request('select',{name:'已有.md'})
  const second=await cli('documents')
  assert.equal(second.scope,first.scope)
  assert.equal(second.documents[0].current,true)
  assert.equal((await cli('read')).text,'甲')
  for (let i=0;i<2;i++) {
    assert.equal((await cli('open')).document,'已有.md')
    assert.equal(events.at(-1).browserUrl,url)
    assert.equal(page().doc.path,join(a,'已有.md'))
  }
  await pick(b)
  const other=await cli('documents')
  assert(other.bound && other.outsideTask && other.scope!==first.scope)
  assert.equal(other.documents[0].current,false)
  const retained=await cli('open')
  assert.equal(retained.outsideTask,true)
  assert.equal(page().doc.path,join(a,'已有.md'))
  assert.equal(page().listing.folder,b)
  await request('save',{version:app.state(page()).version,text:'甲原稿'})
  assert.equal(readFileSync(join(a,'已有.md'),'utf8'),'甲原稿')
  assert.equal((await cli('read',{scope:other.scope,name:'已有.md'})).text,'乙')
  await assert.rejects(cli('batch',create),{status:409})
  await assert.rejects(cli('read'),/选择文档/)
  assert.deepEqual(readdirSync(b),['已有.md'])
  await cli('batch',{scope:other.scope,directories:['仅乙']})
  assert.deepEqual(readdirSync(b).sort(),['仅乙','已有.md'])
  await cli('open',{name:'已有.md'})
  assert.equal(page().doc.path,join(b,'已有.md'))
  const next=await restart()
  await next.fromThread({threadId,action:'open'})
  assert.equal(next.current.url,url)
  assert.equal(next.current.doc.path,join(b,'已有.md'))
  assert.equal((await next.fromThread({threadId,action:'documents'})).scope,other.scope)
})

test('choosing a recent task from an ordinary sidebar keeps the other conversation isolated',async t=>{
  const {app,events}=await setup(t)
  const other=await draft(app), original=other.doc, previous=other.task.data.current
  const threadId=randomUUID()
  await app.fromThread({action:'open',threadId})
  const {url}=app.current
  const before=app.current.doc.id
  const {folders}=await (await post(url,'tasks',{documentId:before})).json()
  const folderKey=folders.find(f=>f.name===other.workspace.name).key
  const {state}=await (await post(url,'switchfolder',{documentId:before,folderKey})).json()
  assert(state.empty && state.folderBound && state.listingId)
  assert(state.session.history.some(s=>s.id===previous && s.external))
  assert.equal(state.session.currentId,threadId)
  const {bound,scope}=await app.fromThread({action:'documents',threadId})
  assert(bound && scope)
  assert.equal((await post(url,'create',{documentId:before,name:'过期'})).status,409)
  assert.equal((await post(url,'create',{documentId:state.id,listingId:state.listingId,name:'新篇'})).status,200)
  await app.fromThread({action:'open',threadId})
  assert.equal(events.at(-1).browserUrl,url)
  assert.equal(app.current.doc.name,'新篇.md')
  assert.equal(other.task.data.current,previous)
  assert.equal(other.doc,original)
  const selected=app.state(app.current)
  const restore=await post(url,'session',{action:'restore',documentId:selected.id,listingId:selected.listingId,currentId:threadId,threadId:previous})
  assert.equal(restore.status,200)
  assert.equal(app.current,other)
  assert.equal(other.doc,original)
})

test('switching a workbench folder leaves its identity, credentials, sibling and URL in place',async t=>{
  const {app,root,events,restart}=await setup(t)
  const original=await draft(app), sibling=original.task.data.current
  const oldKey=original.key, oldFolder=original.workspace.folder
  const copy=join(original.task.cwd,'current.md'), before=readFileSync(copy)
  const threadId=randomUUID()
  app.library.bindSession(original.task,{kind:'ordinary',id:threadId,seen:[],createdAt:Date.now()})
  await app.fromThread({action:'open',threadId})
  const {url,key}=original
  const board=app.library.workbench(threadId)
  const folder=join(root,'新目录')
  mkdirSync(folder)
  writeFileSync(join(folder,'乙.md'),'新任务')
  const call=async(op,body={})=>{
    const page=app.resolveView(key)
    return app.pageRequest(page,key,op,{documentId:page.doc.id,listingId:app.state(page).listingId,...body})
  }
  await call('choose')
  await app.command({action:'browseFolder',docId:events.at(-1).docId,path:folder})
  const siblingPage=app.resolveView(oldKey)
  assert.equal(siblingPage.workspace.folder,oldFolder)
  assert.equal(app.library.workbench(threadId).id,board.id)
  assert.equal(app.library.workbench(threadId).recordId,board.recordId)
  assert.deepEqual(original.task.data.sessions.map(s=>s.id),[threadId,sibling])
  const {scope,outsideTask}=await app.fromThread({action:'documents',threadId})
  assert(scope && outsideTask)
  const shown=await app.pageState(app.resolveView(key),key,true)
  assert.equal(shown.folder,'新目录')
  assert.equal(shown.id,siblingPage.doc.id)
  assert(shown.session.selectedRoot)
  const opened=await call('select',{name:'乙.md',listingId:shown.listingId})
  assert.equal(opened.text,'新任务')
  assert.equal(opened.session.currentId,threadId)
  assert.deepEqual(readFileSync(copy),before)
  assert.equal((await app.fromThread({action:'read',threadId})).text,'新任务')
  const next=await restart()
  await next.fromThread({action:'open',threadId})
  assert.equal(next.current.url,url)
  assert.equal(next.current.doc.path,join(folder,'乙.md'))
  assert.equal(next.resolveView(oldKey).workspace.folder,oldFolder)
  assert.deepEqual(readFileSync(copy),before)
})

test('picker failure keeps the old binding and a later return restores the same review scope',async t=>{
  const {app,root,restart,events}=await setup(t)
  const threadId=randomUUID(), a=join(root,'甲'), b=join(root,'乙')
  mkdirSync(a)
  mkdirSync(b)
  await app.fromThread({action:'open',threadId})
  const {key}=app.current
  const choose=async(instance,path)=>{
    const v=instance.resolveView(key)
    await instance.pageRequest(v,key,'choose',{documentId:v.doc.id,listingId:instance.state(v).listingId})
    return instance.command({action:'browseFolder',docId:events.at(-1).docId,path})
  }
  await choose(app,a)
  const {scope}=await app.fromThread({action:'documents',threadId})
  await app.fromThread({action:'batch',threadId,scope,documents:[{name:'甲.md',create:true,text:'原建议'}]})
  const file=app.library.indexPath
  app.library.indexPath=root
  try { await assert.rejects(choose(app,b)) }
  finally { app.library.indexPath=file }
  assert.equal((await app.fromThread({action:'documents',threadId})).scope,scope)
  assert.equal(app.resolveView(key).workspace.folder,a)
  await choose(app,b)
  const next=await restart()
  await next.fromThread({action:'open',threadId})
  assert.equal(next.current.workspace.folder,b)
  await choose(next,a)
  const result=await next.fromThread({action:'documents',threadId})
  assert.equal(result.scope,scope)
  assert.equal(result.documents[0].pending,1)
  assert.equal(next.resolveView(key).workspace.folder,a)
  assert.equal(next.library.index.filter(item=>item.workspace?.folder===a).length,1)
})

test('two sidebar identities can share a document, diverge, and archive independently across restart',async t=>{
  const {app,root,restart,events,created}=await setup(t)
  const folder=join(root,'共享')
  mkdirSync(folder)
  writeFileSync(join(folder,'甲.md'),'同一份文件')
  writeFileSync(join(folder,'乙.md'),'另一个选择')
  const open=async()=>{
    const threadId=randomUUID()
    await app.fromThread({threadId,action:'open'})
    const {url,key}=app.current
    const postPage=async(op,body={})=>{
      const view=app.resolveView(key)
      return app.pageRequest(view,key,op,{documentId:view.doc.id,listingId:app.state(view).listingId,...body})
    }
    await postPage('choose')
    await app.command({action:'browseFolder',docId:events.at(-1).docId,path:folder})
    const initial=await app.fromThread({threadId,action:'documents'})
    assert(initial.empty && initial.scope)
    await postPage('select',{name:'甲.md'})
    return {threadId,url,key,postPage}
  }
  const a=await open(), b=await open()
  assert.notEqual(a.url,b.url)
  const doc=app.resolveView(a.key).doc
  assert.equal(doc,app.resolveView(b.key).doc)
  await a.postPage('save',{text:'共同更新',version:doc.state().version})
  assert.equal((await app.fromThread({threadId:b.threadId,action:'read'})).text,'共同更新')
  await a.postPage('select',{name:'乙.md'})
  assert.equal(app.resolveView(b.key).doc,doc)
  const archived=[]
  app.bridge.setArchived=async id=>archived.push(id)
  await a.postPage('sessionarchive',{currentId:a.threadId,threadId:a.threadId,archived:true})
  assert.deepEqual(archived,[a.threadId])
  assert.deepEqual(created,[])
  assert.equal(app.resolveView(b.key).doc,doc)
  const next=await restart()
  await assert.rejects(next.fromThread({threadId:a.threadId,action:'open'}),/已归档/)
  const result=await next.fromThread({threadId:b.threadId,action:'open'})
  assert.equal(result.document,'甲.md')
  assert.equal(next.current.url,b.url)
  assert.equal(next.current.doc.state().text,'共同更新')
  assert.equal(next.resolveView(a.key).doc.name,'乙.md')
  assert.equal(next.resolveView(a.key).session.status,'archived')
})

for (const operation of ['select','create','open']) test('a shared task isolates an ordinary page on '+operation,async t=>{
  const {app,restart}=await setup(t)
  const original=await draft(app), previous=original.doc, other=original.key
  const threadId=randomUUID(), folder=original.workspace.folder
  app.library.bindSession(original.task,{kind:'ordinary',id:threadId,seen:[],createdAt:Date.now()})
  const key=original.key
  await app.fromThread({threadId,action:'open'})
  const name='另一篇.md'
  if (operation!=='create') writeFileSync(join(folder,name),'另选')
  if (operation==='open') await app.fromThread({threadId,action:'open',name})
  else await app.pageRequest(original,key,operation,{documentId:previous.id,name})
  assert.equal(app.resolveView(other).doc,previous)
  assert.equal(app.resolveView(key).doc.name,name)
  const next=await restart()
  await next.fromThread({threadId,action:'open'})
  assert.equal(next.current.key,key)
  assert.equal(next.current.doc.path,join(folder,name))
  assert.equal(next.resolveView(other).doc.id,previous.id)
})

test('a request in verification cannot inherit the first folder grant',async t=>{
  const {app,root,events}=await setup(t)
  const threadId=randomUUID(), folder=join(root,'未授权')
  mkdirSync(folder)
  await app.fromThread({threadId,action:'open'})
  const v=app.current
  await app.pageRequest(v,v.key,'choose',{documentId:v.doc.id})
  const {promise,resolve}=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>promise
  const pending=app.fromThread({threadId,action:'documents'})
  await app.command({action:'browseFolder',docId:events.at(-1).docId,path:folder})
  resolve(true)
  await assert.rejects(pending,{status:409})
  assert((await app.fromThread({threadId,action:'documents'})).bound)
})

test('restart keeps a retained editor separate from the new folder and rejects late changes',async t=>{
  const {app,root,events,restart,created}=await setup(t)
  const threadId=randomUUID()
  await app.fromThread({threadId,action:'open'})
  const {key,url}=app.current
  const pick=async name=>{
    const path=join(root,name)
    mkdirSync(path)
    writeFileSync(join(path,'同名.md'),name)
    const v=app.resolveView(key)
    await app.pageRequest(v,key,'choose',{documentId:v.doc.id,listingId:app.state(v).listingId})
    await app.command({action:'browseFolder',docId:events.at(-1).docId,path})
  }
  await pick('之前')
  await app.fromThread({threadId,action:'open',name:'同名.md'})
  const {id:documentId,listingId}=app.state(app.resolveView(key))
  await pick('之后')
  const next=await restart()
  const info=await next.fromThread({threadId,action:'open'})
  assert(info.outsideTask)
  assert.equal(next.current.url,url)
  const v=next.resolveView(key), state=next.state(v)
  assert.equal(state.text,'之前')
  assert.equal(state.folder,'之后')
  assert.equal(documentId,state.id)
  assert.notEqual(state.listingId,listingId)
  for (const token of [listingId,undefined]) {
    await assert.rejects(next.pageRequest(v,key,'create',{documentId,listingId:token,name:'过期'}),{status:409})
  }
  assert.deepEqual(readdirSync(join(root,'之后')),['同名.md'])
  const log=[]
  next.bridge.setArchived=async id=>log.push(id)
  await next.pageRequest(v,key,'sessionarchive',{documentId,listingId:state.listingId,currentId:threadId,threadId,archived:true})
  assert.deepEqual(log,[threadId])
  assert.deepEqual(created,[])
  await assert.rejects(next.fromThread({threadId,action:'documents'}),/已归档/)
})

test('opening a shared review isolates the editor without losing decision metadata',async t=>{
  const {app,restart}=await setup(t)
  const original=await draft(app), previous=original.doc, other=original.key
  const threadId=randomUUID()
  app.library.bindSession(original.task,{kind:'ordinary',id:threadId,seen:[],createdAt:Date.now()})
  const key=original.key
  await app.fromThread({threadId,action:'open'})
  const {scope}=await app.fromThread({threadId,action:'documents'})
  const name='待审.md'
  await app.fromThread({threadId,action:'batch',scope,documents:[{name,create:true,text:'建议',decision:'review'}],
    spec:{feature:'审阅选篇',requests:['隔离选篇'],decisions:[{id:'review',title:'切换审阅稿'}]}})
  const review=(instance,addr)=>{
    const v=instance.resolveView(addr)
    return instance.pageRequest(v,addr,'taskreview',{documentId:v.doc.id})
  }
  const {documents:[{id,version,items}]}=await review(app,key)
  const state=await app.pageRequest(original,key,'taskopen',{documentId:previous.id,scope,id,name,version,suggestionId:items[0].id})
  assert.equal(state.id,id)
  assert.equal(state.session.pageId,threadId)
  assert.equal(app.resolveView(other).doc,previous)
  const next=await restart()
  await next.fromThread({threadId,action:'open'})
  assert.equal(next.current.doc.name,name)
  assert.equal(next.resolveView(other).doc.id,previous.id)
  const read=await next.fromThread({threadId,action:'read',scope,name})
  assert.equal(read.pendingEdits[0].spec.decision,'review')
  for (const addr of [key,other]) {
    const result=await review(next,addr)
    assert.equal(result.scope,scope)
    assert.equal(result.documents[0].items[0].spec.group,items[0].spec.group)
  }
})
