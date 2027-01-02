import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { openDraft } from './folder-actions.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-draft-folders-')))
  const home=join(root,'profile'), drafts=join(home,'Drafts')
  const ordinary=randomUUID(), created=[], events=[]
  const bridge={
    async checkOrdinary(id){ assert.equal(id,ordinary) },
    async create(){ const id=randomUUID(); created.push(id); return id },
    async verify(){ return true },
    async read(){ return {busy:false,turns:[]} },
    async close(){}
  }
  function start() {
    const app=new Workbench({home,bridge,notify:event=>events.push(event)})
    app.origin='http://127.0.0.1:12345'
    return app
  }
  let app=start()
  const restart=async()=>{ await app.close(); app=start(); return app }
  t.after(async()=>{ await app.close(); rmSync(root,{recursive:true,force:true}) })
  return {app,root,drafts,ordinary,created,events,restart}
}

function checkDraft(app,drafts) {
  const file=app.current.doc.path, folder=dirname(file)
  const state=app.state(app.current)
  assert.equal(dirname(folder),drafts)
  assert.equal(basename(file),basename(folder)+'.md')
  assert.equal(readFileSync(file,'utf8'),'')
  assert.equal(state.folderBound,true)
  assert.equal(state.folder,basename(folder))
  assert.deepEqual(readdirSync(folder).filter(name=>name.endsWith('.md')),[state.name])
  return {folder,file,state}
}

test('consecutive menu drafts get separate folders, conversations and material libraries',async t=>{
  const {app,drafts,created}=setup(t)
  await app.command({action:'new'})
  const first=checkDraft(app,drafts)
  await app.command({action:'new'})
  const second=checkDraft(app,drafts)
  assert.notEqual(second.folder,first.folder)
  assert.notEqual(second.state.materialScope,first.state.materialScope)
  assert.notEqual(new URL(second.state.session.url).pathname,new URL(first.state.session.url).pathname)
  assert.equal(created.length,2)
  assert.deepEqual(new Set(app.list().drafts.map(d=>d.path)),new Set([first.file,second.file]))
  assert.deepEqual(readdirSync(drafts).sort(),[basename(first.folder),basename(second.folder)].sort())
  assert.deepEqual((await app.request(app.current,'documents',{})).documents.map(d=>d.name),[second.state.name])
})

test('an unavailable index leaves no new task, empty draft, or chat registration on retry',async t=>{
  const {app,drafts,ordinary,created,restart}=setup(t)
  const index=app.library.indexPath
  app.library.indexPath=join(app.library.home,'missing','library.json')
  for (const attempt of [
    ()=>app.command({action:'newDraft'}),
    ()=>app.fromThread({action:'open',threadId:ordinary})
  ]) {
    await assert.rejects(attempt())
    assert.deepEqual(readdirSync(drafts),[])
    assert.deepEqual(app.library.index,[])
    assert.equal(app.library.opened.size,0)
    assert.deepEqual(created,[])
  }
  app.library.indexPath=index
  const next=await restart()
  await next.fromThread({action:'open',threadId:ordinary})
  assert.equal(next.state(next.current).empty,true)
  assert.deepEqual(readdirSync(drafts),[])
  await next.request(next.current,'create',{documentId:next.current.doc.id,name:'未命名'})
  assert.equal(checkDraft(next,drafts).state.name,'未命名.md')
})

test('an ordinary chat restores its draft folder and selected sibling without duplicating the menu entry',async t=>{
  const {app,drafts,ordinary,created,events,restart}=setup(t)
  const open=client=>client.fromThread({action:'open',threadId:ordinary})
  await openDraft(app,ordinary)
  const {folder,state}=checkDraft(app,drafts)
  const second=await app.request(app.current,'create',{documentId:state.id,name:'提纲'})
  assert.equal(app.current.doc.path,join(folder,'提纲.md'))
  assert.equal(second.materialScope,state.materialScope)
  assert.equal(second.session.url,state.session.url)
  await app.request(app.current,'reveal',{documentId:second.id,scope:second.materialScope})
  assert.deepEqual(events.at(-1),{event:'revealMaterials',path:join(folder,'assets')})
  writeFileSync(join(folder,'assets','参考.md'),'参考资料')
  assert.equal((await open(app)).document,'提纲.md')
  const next=await restart()
  const entries=next.list().drafts
  assert.equal(entries.length,1)
  assert.equal(entries[0].path,join(folder,'提纲.md'))
  assert.equal((await open(next)).document,'提纲.md')
  assert.equal(next.current.doc.id,second.id)
  const fromMenu=await next.command({action:'open',path:entries[0].path})
  assert.equal(new URL(fromMenu.url).pathname,'/'+ordinary)
  assert.equal(next.list().drafts.length,1)
  assert.deepEqual(created,[])
})

test('explicit Drafts command starts a separate task even while an external workspace is active',async t=>{
  const {app,root,drafts}=setup(t)
  const external=join(root,'外部工作区')
  mkdirSync(external)
  writeFileSync(join(external,'正文.md'),'原文')
  await app.command({action:'open',path:join(external,'正文.md')})
  const previous=app.current
  await app.command({action:'bindFolder',docId:previous.task.id,path:external})
  await app.command({action:'newDraft'})
  checkDraft(app,drafts)
  assert.notEqual(app.current,previous)
  assert.deepEqual(readdirSync(external),['正文.md'])
  assert.equal(readFileSync(join(external,'正文.md'),'utf8'),'原文')
})

test('old flat drafts remain available and existing or previously used folder names are never recycled',async t=>{
  const {app,drafts,restart}=setup(t)
  const old=join(drafts,'历史.md'), reserved=join(drafts,'未命名')
  writeFileSync(old,'旧稿')
  for (const name of ['历史.assets','assets']) {
    mkdirSync(join(drafts,name))
    writeFileSync(join(drafts,name,'参考.md'),'仅用作素材')
  }
  mkdirSync(reserved)
  await app.command({action:'new'})
  const first=checkDraft(app,drafts)
  assert.notEqual(first.folder,reserved)
  assert.deepEqual(readdirSync(reserved),[])
  rmSync(first.folder,{recursive:true})
  const next=await restart()
  await next.command({action:'new'})
  const second=checkDraft(next,drafts)
  assert.notEqual(second.folder,first.folder)
  assert.deepEqual(new Set(next.list().drafts.map(d=>d.path)),new Set([old,second.file]))
  await next.command({action:'open',path:old})
  assert.equal(next.current.doc.path,old)
  assert.equal(next.state(next.current).text,'旧稿')
  assert.equal(readFileSync(old,'utf8'),'旧稿')
})

test('creating from the legacy inbox starts a folder and never writes a second flat file',async t=>{
  const {app,drafts}=setup(t)
  const old=join(drafts,'旧稿.md')
  writeFileSync(old,'保留')
  await app.command({action:'open',path:old})
  const create=name=>app.request(app.current,'create',{documentId:app.current.doc.id,name})
  for (const name of ['旧稿','../越界','assets','旧稿.assets','.hidden']) await assert.rejects(create(name))
  const created=await create('发布稿')
  assert.equal(app.current.doc.path,join(drafts,'发布稿','发布稿.md'))
  assert.equal(created.folder,'发布稿')
  assert.equal(created.folderBound,true)
  assert.equal(readFileSync(old,'utf8'),'保留')
  assert.deepEqual(readdirSync(drafts).filter(f=>f.endsWith('.md')),['旧稿.md'])
  await create('大纲')
  assert.equal(app.current.doc.path,join(drafts,'发布稿','大纲.md'))
  assert.equal(app.list().drafts.find(d=>d.folder==='发布稿').path,app.current.doc.path)
})
