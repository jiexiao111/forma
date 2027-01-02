import test from 'node:test'
import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import {linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-launch-')))
  const home=join(root,'profile'),folder=join(root,'任务'),events=[]
  mkdirSync(folder)
  const bridge={
    async checkOrdinary(){return true}, async create(){return randomUUID()}, async verify(){return true},
    async read(){return {turns:[],busy:false}},async close(){}
  }
  function start() {
    const service=new Workbench({home,bridge,notify:e=>events.push(e)})
    service.addresses.pin(1234)
    service.origin='http://127.0.0.1:1234'
    return service
  }
  let app=start()
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true})})
  const restart=async()=>{await app.close();app=start();return app}
  const threadId=randomUUID()
  const open=(name,id=threadId)=>app.fromThread({action:'open',threadId:id,name})
  async function bindEmpty() {
    await open()
    await app.command({action:'bindFolder',path:folder,docId:app.current.task.id})
    assert(app.current.doc.empty && app.current.workspace.bound)
  }
  return {app,root,folder,events,threadId,open,bindEmpty,restart}
}

test('missing targets never acquire a task, broaden a single selection, or switch an unrelated sidebar',async t=>{
  const {app,folder,events,threadId,open}=setup(t)
  writeFileSync(join(folder,'B.md'),'同级文档')
  await assert.rejects(open('B'),/找不到.*B/)
  assert.deepEqual(app.library.index,[])
  assert.equal(app.current,null)
  const file=join(folder,'A.md')
  writeFileSync(file,'单篇')
  app.library.open({path:file},threadId)
  await open('A')
  const previous=app.current
  await assert.rejects(open('B'),/找不到.*B/)
  await assert.rejects(open('C',randomUUID()),/找不到.*C/)
  assert.equal(app.current,previous)
  assert.equal(previous.doc.path,file)
  assert.equal(events.length,1)
  assert.equal(app.library.index.length,1)
})

test('a folder without usable documents stays empty until one explicit creation',async t=>{
  const {app,root,folder,open,bindEmpty}=setup(t)
  await bindEmpty()
  const outside=join(root,'other')
  mkdirSync(outside)
  const elsewhere=join(outside,'outside.md')
  writeFileSync(elsewhere,'不是本任务')
  for (const name of ['assets','node_modules','.secret','插图.assets']) {
    mkdirSync(join(folder,name))
    writeFileSync(join(folder,name,'B.md'),'不能选')
  }
  symlinkSync(elsewhere,join(folder,'link.md'))
  symlinkSync(outside,join(folder,'跳转'))
  linkSync(elsewhere,join(folder,'hard.md'))
  writeFileSync(join(folder,'无效.md'),Buffer.from([0xff]))
  const files=()=>readdirSync(folder,{recursive:true,withFileTypes:true}).map(e=>join(e.parentPath,e.name)).sort()
  const initial=files()
  for (const name of ['B','link.md','hard.md','../outside.md','跳转/outside.md','assets/B.md','无效.md']) {
    await assert.rejects(open(name))
  }
  await open()
  const v=app.current,documentId=v.doc.id
  assert(app.state(v).empty)
  assert.deepEqual(files(),initial)
  const create=()=>app.request(v,'create',{name:'新文档',documentId})
  const attempts=await Promise.allSettled([create(),create()])
  assert.deepEqual(attempts.map(a=>a.status),['fulfilled','rejected'])
  assert.equal(v.doc.path,join(folder,'新文档.md'))
  assert.deepEqual(files(),[...initial,v.doc.path].sort())
  assert.equal(readFileSync(elsewhere,'utf8'),'不是本任务')
})

for (const choice of [0,0.999]) test('only an empty task draws a random readable document, draw '+choice,async t=>{
  const {app,folder,open,bindEmpty}=setup(t)
  await bindEmpty()
  mkdirSync(join(folder,'资料'))
  writeFileSync(join(folder,'正文.md'),'甲')
  writeFileSync(join(folder,'资料','附录.markdown'),'乙')
  const draws=t.mock.method(Math,'random',()=>choice)
  await open()
  const chosen=choice===0 ? '正文.md' : '附录.markdown'
  assert.equal(app.current.doc.name,chosen)
  const v=app.current
  // With the materials tab visible the page cannot confirm the chosen document yet.
  assert.equal((await app.pageState(v,v.key,true)).showDocument,true)
  assert.equal((await app.pageState(v,v.key,true,v.doc.id)).showDocument,undefined)
  assert.equal((await open()).document,chosen)
  assert.equal((await app.pageState(v,v.key,true)).showDocument,undefined)
  await assert.rejects(open('C'),/找不到.*C/)
  assert.equal(app.current.doc.name,chosen)
  assert.equal(draws.mock.callCount(),1)
  assert.equal(app.library.index.filter(x=>x.path).length,1)
})

test('exact paths win, ambiguous short names and a wrong extension preserve the selected file and working copy',async t=>{
  const {app,folder,events,open,bindEmpty}=setup(t)
  await bindEmpty()
  for (const dir of ['甲','乙']) {
    mkdirSync(join(folder,dir))
    writeFileSync(join(folder,dir,'B.md'),dir)
  }
  writeFileSync(join(folder,'C.md.md'),'后缀')
  await open('乙/B.md')
  const v=app.current, first=v.doc
  const copy=()=>readFileSync(join(v.task.cwd,'current.md'),'utf8')
  const original=copy(),count=events.length
  await assert.rejects(open('B'),/多篇.*B/)
  await assert.rejects(open('C.md'),/找不到.*C.md/)
  await assert.rejects(open('缺少/B.md'),/找不到.*缺少\/B.md/)
  assert.equal(v.doc,first)
  assert.equal(copy(),original)
  assert.equal(events.length,count)
  writeFileSync(join(folder,'B.md'),'根目录')
  assert.equal((await open('B.md')).directory,undefined)
  assert.equal(app.state(v).text,'根目录')
  assert.equal((await open('甲/B')).directory,'甲')
  assert.equal(app.state(v).text,'甲')
})

test('a named read-only launch after restart works even if the previous file is gone',async t=>{
  const {app,open,restart}=setup(t)
  await app.command({action:'newDraft'})
  const {doc,workspace,key}=app.current, id=doc.data.current
  writeFileSync(join(workspace.folder,'B.md'),'已有 B')
  const previous=join(workspace.folder,'旧目录')
  mkdirSync(previous)
  writeFileSync(join(previous,'A.md'),'旧篇')
  await open('旧目录/A.md',id)
  renameSync(previous,join(workspace.folder,'已移动'))
  const next=await restart()
  await assert.rejects(open('C',id),/找不到.*C/)
  assert.equal(next.current,null)
  assert.equal((await open('B',id)).kind,'readonly')
  const v=next.current
  assert.equal(v.key,key)
  assert.equal((await next.pageState(v,key,false)).showDocument,undefined)
  const state=await next.pageState(v,key,true)
  assert.equal(state.text,'已有 B')
  assert.equal(state.showDocument,true)
  const status=()=>next.fromThread({action:'status',threadId:id})
  assert.equal((await status()).visible,false)
  assert.equal((await next.pageState(v,key,true,doc.id)).showDocument,true)
  assert.equal((await status()).visible,false)
  assert.equal((await next.pageState(v,key,true,state.id)).showDocument,undefined)
  assert.equal((await status()).visible,true)
  assert.equal(state.session.kind,'readonly')
  assert.deepEqual(readdirSync(workspace.folder).sort(),['B.md','已移动',doc.name].sort())
  assert.equal((await open(undefined,id)).document,'B.md')
})

test('a same-name replacement during read-only verification cannot take over the selection',async t=>{
  const {app,open,restart,events}=setup(t)
  await app.command({action:'newDraft'})
  const {doc,workspace}=app.current, id=doc.data.current
  const file=join(workspace.folder,'B.md')
  writeFileSync(file,'原稿')
  const next=await restart()
  next.bridge.verify=async()=>{
    renameSync(file,join(workspace.folder,'原稿.md'))
    writeFileSync(file,'替换稿')
    return true
  }
  await assert.rejects(open('B',id),{status:409})
  assert.equal(next.current,null)
  assert.equal(next.library.ordinaryOwner(id),undefined)
  assert.equal(next.library.index.find(d=>d.id===doc.id).workspace.activeId,doc.id)
  assert.equal(events.length,0)
})
