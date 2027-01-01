import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { bind, openDraft } from './folder-actions.mjs'
import { serve } from '../service/http.mjs'
import { listMaterials } from '../service/materials.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-rename-')))
  const home=join(root,'profile'), ordinary=randomUUID(), created=[]
  const bridge={
    async rebind(request,commit){ commit() },
    async checkOrdinary(id){ assert.equal(id,ordinary) },
    async create(){ const id=randomUUID(); created.push(id); return id },
    async verify(){ return true },
    async read(){ return {turns:[],busy:false} },
    async close(){}
  }
  function start() {
    const app=new Workbench({home,bridge})
    app.origin='http://127.0.0.1:12345'
    return app
  }
  let app=start()
  t.after(async()=>{ await app.close(); rmSync(root,{recursive:true,force:true}) })
  return {app,root,ordinary,created,async restart(){ await app.close(); app=start(); return app }}
}

const open=(app,threadId)=>app.fromThread({action:'open',threadId})
const rename=(app,op,name,state=app.state(app.current))=>app.request(app.current,op,{
  documentId:state.id,previous:op==='renamefolder'?state.folder:state.name,name
})
const save=(app,state,text)=>app.request(app.current,'save',{documentId:state.id,version:state.version,text})
const rejected=promise=>assert.rejects(promise,error=>error.status>=400 && error.status<500 && error.status!==404)

test('draft folder and document can be renamed independently without losing review, save or session state',async t=>{
  const {app,ordinary,restart,created}=setup(t)
  await openDraft(app,ordinary)
  const start=await save(app,app.state(app.current),'初稿')
  const {version}=await app.fromThread({action:'read',threadId:ordinary})
  await app.fromThread({action:'suggest',threadId:ordinary,version,edits:[{before:'初稿',after:'修改稿'}]})
  const old=app.current.doc.path
  const doc=await rename(app,'renamedocument','第一章')
  assert.equal(doc.name,'第一章.md')
  assert.equal(doc.folder,start.folder)
  assert(!existsSync(old))
  assert.equal(doc.suggestions[0].after,'修改稿')
  const task=await rename(app,'renamefolder','小说')
  const file=join(app.library.draftsPath,'小说','第一章.md')
  assert.equal(task.folder,'小说')
  assert.equal(task.name,doc.name)
  assert.equal(task.session.url,start.session.url)
  assert.equal(task.id,start.id)
  assert.equal(readFileSync(file,'utf8'),'初稿')
  assert(!existsSync(join(app.library.draftsPath,start.folder)))
  assert.equal(app.list().drafts[0].path,file)
  assert.equal(app.list().recent[0].path,file)
  await save(app,task,'初稿\n\n后记')
  const next=await restart()
  assert.equal((await open(next,ordinary)).document,'第一章.md')
  const restored=next.state(next.current)
  assert.equal(restored.id,start.id)
  assert.equal(restored.folder,'小说')
  assert.equal(restored.suggestions.length,1)
  await next.request(next.current,'decide',{documentId:restored.id,decision:'accept',
    version:restored.version,ids:[restored.suggestions[0].id]})
  assert.equal(readFileSync(file,'utf8'),'修改稿\n\n后记')
  assert.equal(next.list().drafts.length,1)
  assert.equal(created.length,0)
})

test('folder rename moves sibling files and shared assets and keeps both active workbenches valid',async t=>{
  const {app,root,ordinary,created,restart}=setup(t)
  const folder=join(root,'旧任务'), moved=join(root,'新任务')
  mkdirSync(join(folder,'assets'),{recursive:true})
  writeFileSync(join(folder,'assets','采访.txt'),'采访记录')
  const link='[采访](assets/采访.txt)'
  writeFileSync(join(folder,'A.md'),'提纲\n'+link)
  writeFileSync(join(folder,'B.markdown'),'正文\n'+link)
  await openDraft(app,ordinary)
  await bind(app,folder)
  const first=app.current
  await app.command({action:'newDraft'})
  // Reproduce two independent bindings made before the picker resumed tasks.
  app.current.workspace.bind(folder)
  app.current.workspace.recordOpen(++app.openOrder)
  const b=await app.request(app.current,'select',{documentId:app.current.doc.id,name:'B.markdown'})
  const task=await rename(app,'renamefolder','新任务')
  assert.equal(task.name,b.name)
  assert.equal(task.session.url,b.session.url)
  assert(!existsSync(folder))
  assert.equal(app.state(first).folder,'新任务')
  assert.equal(first.doc.path,join(moved,'A.md'))
  const renamed=await rename(app,'renamedocument','第二章')
  assert.equal(renamed.name,'第二章.markdown')
  assert.equal(renamed.id,b.id)
  assert.equal(readFileSync(join(moved,renamed.name),'utf8'),'正文\n'+link)
  assert.equal(readFileSync(join(moved,'assets','采访.txt'),'utf8'),'采访记录')
  const {items}=await listMaterials(first.doc,first.workspace)
  assert.equal(items[0].referenceCount,2)
  const next=await restart()
  assert.equal((await open(next,ordinary)).document,'A.md')
  assert.equal(next.current.doc.path,join(moved,'A.md'))
  assert.equal((await open(next,created[0])).document,'第二章.markdown')
  assert.equal(next.current.doc.path,join(moved,renamed.name))
  assert.equal(next.current.doc.id,b.id)
  assert.equal(created.length,1)
})

test('invalid, occupied and stale rename requests leave existing files and folders untouched',async t=>{
  const {app,ordinary}=setup(t)
  await openDraft(app,ordinary)
  const old=await save(app,app.state(app.current),'原稿')
  const draft=app.current.doc.path, owner=app.current.workspace.folder
  const other=join(owner,'已有.md'), busy=join(app.library.draftsPath,'已有任务')
  writeFileSync(other,'保留')
  mkdirSync(busy)
  symlinkSync(other,join(owner,'链接.md'))
  symlinkSync(busy,join(app.library.draftsPath,'链接任务'))
  const unchanged=readFileSync(app.library.indexPath)
  for (const op of ['renamedocument','renamefolder']) {
    for (const name of ['','   ','.隐藏','../逃逸','目录/另一篇','a\\b','a:b','无效\0字符','字'.repeat(100)]) {
      await rejected(rename(app,op,name))
    }
    await rejected(rename(app,op,'新名称',{...old,id:randomUUID()}))
    await rejected(rename(app,op,'新名称',{...old,name:'旧名称.md',folder:'旧任务'}))
  }
  for (const name of ['已有.md','已有','链接.md']) await rejected(rename(app,'renamedocument',name))
  for (const name of ['已有任务','链接任务']) await rejected(rename(app,'renamefolder',name))
  assert.deepEqual(readFileSync(app.library.indexPath),unchanged)
  assert.equal(readFileSync(draft,'utf8'),'原稿')
  assert.equal(readFileSync(other,'utf8'),'保留')
  assert(existsSync(busy))
  assert.equal(app.current.doc.path,draft)
  assert.equal(app.current.workspace.folder,owner)
})

test('standalone rename leaves linked legacy materials accessible, even after restart',async t=>{
  const {app,root,restart}=setup(t)
  const dir=join(root,'个人文档')
  mkdirSync(join(dir,'指南.assets'),{recursive:true})
  writeFileSync(join(dir,'指南.assets','素材.txt'),'资料')
  const text='[材料](指南.assets/素材.txt)'
  writeFileSync(join(dir,'指南.md'),text)
  await app.command({action:'open',path:join(dir,'指南.md')})
  const before=app.state(app.current)
  const after=await rename(app,'renamedocument','新指南.md')
  assert.equal(after.id,before.id)
  assert.equal(readFileSync(join(dir,'新指南.md'),'utf8'),text)
  const next=await restart()
  await next.command({action:'open',docId:after.id})
  const {items}=await listMaterials(next.current.doc,next.current.workspace)
  assert.equal(items[0].relativePath,'指南.assets/素材.txt')
  assert.equal(items[0].used,true)
})

test('failure to persist the library restores the original file and folder',async t=>{
  const {app,root,ordinary}=setup(t)
  await openDraft(app,ordinary)
  const original=app.current.doc.path
  const previous=app.library.indexPath
  app.library.indexPath=join(root,'missing','library.json')
  await assert.rejects(rename(app,'renamedocument','新名字'))
  await assert.rejects(rename(app,'renamefolder','新目录'))
  app.library.indexPath=previous
  assert.equal(app.current.doc.path,original)
  assert(existsSync(original))
  assert(!existsSync(join(app.library.draftsPath,'新目录')))
  assert.equal(app.list().drafts[0].path,original)
})

test('HTTP rename rejects old revisions and preserves the workspace URL',async t=>{
  const {app,ordinary}=setup(t)
  const server=await serve(app)
  t.after(()=>{server.close();server.closeAllConnections()})
  await openDraft(app,ordinary)
  const original=app.state(app.current), url=app.current.url
  const post=(op,body)=>fetch(url+op,{method:'POST',headers:{origin:app.origin,'content-type':'application/json'},
    body:JSON.stringify({documentId:original.id,...body})})
  const folder=await post('renamefolder',{previous:original.folder,name:'故事集',version:original.version})
  assert.equal(folder.status,200)
  assert.equal((await folder.json()).folder,'故事集')
  writeFileSync(app.current.doc.path,'外部修改')
  const body={previous:original.name,name:'故事一',version:original.version}
  assert.equal((await post('renamedocument',body)).status,409)
  const fresh=await fetch(url+'state').then(r=>r.json())
  assert.equal(fresh.name,original.name)
  const result=await post('renamedocument',{...body,version:fresh.version})
  assert.equal(result.status,200)
  const after=await result.json()
  assert.equal(after.name,'故事一.md')
  assert.equal(after.text,'外部修改')
  assert.equal(after.session.url,original.session.url)
})

test('opening a single Markdown file cannot authorize renaming its parent directory',async t=>{
  const {app,root}=setup(t)
  const path=join(root,'未绑定')
  mkdirSync(path)
  writeFileSync(join(path,'单篇.md'),'正文')
  writeFileSync(join(path,'其他.md'),'原样保留')
  await app.command({action:'open',path:join(path,'单篇.md')})
  assert.equal(app.state(app.current).folderBound,false)
  await rejected(rename(app,'renamefolder','新目录'))
  assert(!existsSync(join(root,'新目录')))
  assert.equal(readFileSync(join(path,'单篇.md'),'utf8'),'正文')
  assert.equal(readFileSync(join(path,'其他.md'),'utf8'),'原样保留')
})
