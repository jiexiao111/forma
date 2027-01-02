import {test} from 'node:test'
import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {managedReferences} from '../service/material-reader.mjs'
import {bind} from './folder-actions.mjs'

async function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-references-')))
  const home=join(root,'profile'),created=[]
  const bridge={
    async create(options) { created.push(options); return randomUUID() },
    async read() { return {busy:false,turns:[]} },
    async rebind(request,commit) { commit() },
    async close() {}
  }
  const app=new Workbench({home,bridge})
  t.after(async()=>{ await app.close(); fs.rmSync(root,{recursive:true,force:true}) })
  await app.command({action:'new'})
  const v=app.current, task=v.task, threadId=task.data.current
  const folder=v.workspace.folder, assets=join(folder,'assets')
  fs.mkdirSync(assets)
  fs.writeFileSync(join(assets,'xx.md'),'原始访谈')
  const request=(action,params={})=>app.fromThread({action,threadId,...params})
  const cli=(args,body)=>JSON.parse(execFileSync('./bin/forma',args,{
    env:{...process.env,FORMA_HOME:home,CODEX_THREAD_ID:threadId},
    input:JSON.stringify(body) ?? '',stdio:['pipe','pipe','pipe'],encoding:'utf8'
  }))
  return {root,home,created,app,v,task,folder,assets,threadId,request,cli}
}

test('read-only materials do not switch documents, consume pending changes or expose other drafts',async t=>{
  const {v,task,created,folder,request,app}=await fixture(t)
  assert.match(created[0].instructions,/forma materials/)
  const resume=v.workspace.select('简历',true)
  resume.save({text:'简历正文',version:resume.state().version})
  resume.suggest(resume.synced,[{before:'简历正文',after:'待审内容'}])
  const state=app.state(v)
  fs.writeFileSync(join(folder,'其他文档.md'),'当前任务另一篇文档')
  const snapshot=()=>[task.metadata,resume.metadata,resume.path,join(task.cwd,'current.md'),app.library.indexPath]
    .map(file=>fs.readFileSync(file,'utf8'))
  const before=snapshot()
  const list=await request('materials')
  assert.deepEqual(list.materials.map(m=>m.relativePath),['assets/xx.md'])
  assert(!JSON.stringify(list).includes('原始访谈'))
  const result=await request('material',{scope:list.scope,name:'assets/xx.md'})
  assert.equal(result.text,'原始访谈')
  for (const secret of [v.key,folder,'简历正文','待审内容','其他文档.md']) {
    assert(!JSON.stringify([list,result]).includes(secret))
  }
  assert.deepEqual(snapshot(),before)
  assert.equal(v.doc,resume)
  assert.equal(created.length,1)
  assert.deepEqual(app.state(v).suggestions,state.suggestions)
})

test('existing historical chat can use the CLI without a socket, open editor or session migration',async t=>{
  const {app,home,task,v,threadId,created,assets,cli}=await fixture(t)
  await app.request(v,'session',{action:'new'})
  assert.notEqual(task.data.current,threadId)
  const index=join(home,'library.json')
  const entries=structuredClone(app.library.index)
  delete entries.find(i=>i.id===task.id).threadIds // pre-index Forma record
  fs.writeFileSync(index,JSON.stringify(entries))
  const files=[index,task.metadata,join(task.cwd,'AGENTS.md'),join(task.cwd,'current.md')]
  const snapshot=()=>files.map(file=>fs.readFileSync(file,'utf8'))
  const before=snapshot()
  const {scope}=cli(['materials'])
  assert.equal(cli(['material','--scope',scope,'assets/xx.md']).text,'原始访谈')
  const large='对话内容\n'.repeat(43000)
  fs.writeFileSync(join(assets,'xx.md'),large)
  assert.equal(cli(['material'],{scope,name:'xx.md'}).text,large)
  assert.deepEqual(snapshot(),before)
  assert.equal(created.length,2)
  assert(!fs.existsSync(join(home,'runtime.json')))
})

test('read-only requests reject write fields, invalid scopes and unsafe files',async t=>{
  const {assets,folder,task,request,cli}=await fixture(t)
  const name='xx.md',file=join(assets,name)
  const {scope}=await request('materials')
  for (const extra of [{text:'覆盖'}, {version:'a'}, {create:true,text:'新建'}, {create:false}, {path:file}]) {
    await assert.rejects(request('material',{scope,name,...extra}),{status:403})
    assert.throws(()=>cli(['material'],{scope,name,...extra}),/只读/)
  }
  for (const action of ['documents','suggest','batch']) {
    await assert.rejects(request(action,{scope,name:task.name}),{status:403})
  }
  for (const extra of [{create:true},{text:'替换'},{version:'a'},{edits:[]}]) {
    await assert.rejects(request('read',{scope,name:task.name,...extra}),{status:403})
  }
  fs.symlinkSync(task.path,join(assets,'链接.md'))
  fs.linkSync(task.path,join(assets,'硬链接.md'))
  fs.symlinkSync(folder,join(folder,'其他.assets'))
  fs.writeFileSync(join(assets,'.隐藏.md'),'隐藏')
  for (const unsafe of ['../xx.md','assets/../xx.md',file,'链接.md','硬链接.md','.隐藏.md',
    '其他.assets/'+task.name,'assets/nested/xx.md',task.name]) {
    await assert.rejects(request('material',{name:unsafe,scope}))
  }
  for (const stale of [undefined,null,'过期']) {
    await assert.rejects(request('material',{name,scope:stale}),{status:409})
  }
  assert.deepEqual((await request('materials')).materials.map(m=>m.name),[name])
  assert.equal(fs.readFileSync(file,'utf8'),'原始访谈')
  fs.renameSync(assets,join(folder,'旧目录'))
  fs.symlinkSync(folder,assets)
  await assert.rejects(request('materials'),{status:403})
})

test('a historical read-only CLI reads saved siblings and assets without registering files or changing selection',async t=>{
  const {app,home,task,v,threadId,created,folder,request,cli}=await fixture(t)
  assert.match(created[0].instructions,/forma documents/)
  assert.match(created[0].instructions,/read --scope/)
  const active=v.workspace.select('正在写',true)
  active.save({text:'正文',version:active.state().version})
  active.suggest(active.synced,[{before:'正文',after:'待审文字'}],threadId)
  app.state(v)
  await app.request(v,'session',{action:'new'})
  assert.notEqual(task.data.current,threadId)
  fs.mkdirSync(join(folder,'资料','子目录'),{recursive:true})
  const names=['提纲.md','资料/子目录/提纲.md']
  fs.writeFileSync(join(folder,names[0]),'根目录正文')
  fs.writeFileSync(join(folder,names[1]),'\uFEFF嵌套\r\n正文')
  const snapshot=()=>[fs.readdirSync(join(home,'Records')),fs.readdirSync(join(home,'Sessions')),
    ...[app.library.indexPath,task.metadata,active.metadata,join(task.cwd,'current.md')].map(f=>fs.readFileSync(f,'utf8'))]
  const before=snapshot()
  const {scope,directories,documents}=cli(['documents'])
  assert.deepEqual(directories,['资料'])
  assert.deepEqual(documents.find(d=>d.current),{name:active.name,current:true,pending:1})
  assert.equal(cli(['read']).text,'正文')
  assert.deepEqual(cli(['documents','--scope',scope,'资料']).directories,['资料/子目录'])
  assert.equal(cli(['documents','--scope',scope,'资料/子目录']).documents[0].name,names[1])
  assert.deepEqual(cli(['read','--scope',scope,...names]).documents,[
    {document:names[0],text:'根目录正文'},{document:names[1],text:'嵌套\n正文'}
  ])
  assert.equal(cli(['material','--scope',scope,'assets/xx.md']).text,'原始访谈')
  assert.equal((await request('read',{scope,name:names[1]})).text,'嵌套\n正文')
  assert(!JSON.stringify(await request('read',{scope,names:[active.name]})).includes('待审文字'))
  assert.equal(v.doc,active)
  assert.deepEqual(snapshot(),before)
  assert(!fs.existsSync(join(home,'runtime.json')))
})

test('managed document reads enforce the task boundary, batch limits and live binding',async t=>{
  const {app,task,home,threadId,root,folder,request}=await fixture(t)
  const {scope}=await request('documents')
  const outside=join(root,'任务外.md')
  fs.writeFileSync(outside,'任务外')
  fs.symlinkSync(outside,join(folder,'外链.md'))
  fs.linkSync(outside,join(folder,'硬链接.md'))
  fs.symlinkSync(root,join(folder,'链接'))
  fs.writeFileSync(join(folder,'.隐藏.md'),'隐藏')
  for (const directory of ['..','链接','.git','node_modules','assets','旧.assets','/tmp','子//目录']) {
    await assert.rejects(request('documents',{scope,directory}))
    await assert.rejects(request('read',{scope,names:[directory+'/任务外.md']}))
  }
  for (const name of [outside,'外链.md','硬链接.md','.隐藏.md','assets/xx.md','../任务外.md','不存在.md']) {
    await assert.rejects(request('read',{scope,names:[task.name,name]}))
  }
  for (const names of [[],[task.name,task.name],Array(101).fill('文档.md')]) {
    await assert.rejects(request('read',{scope,names}))
  }
  for (const name of ['大.md','小.md']) fs.writeFileSync(join(folder,name),'x'.repeat(4194305))
  await assert.rejects(request('read',{scope,names:['大.md','小.md']}),{status:413})
  const next=join(root,'换绑')
  fs.mkdirSync(next)
  fs.writeFileSync(join(next,task.name),'另一任务')
  await bind(app,next)
  await assert.rejects(request('read',{scope,names:[task.name]}),{status:409})
  const fresh=await request('documents')
  assert.notEqual(fresh.scope,scope)
  app.library.unbind(task,threadId)
  assert.equal(managedReferences(home,{action:'read',threadId,scope:fresh.scope,names:[task.name]}),undefined)
})

test('shared and legacy material names, images and attachments match the task inventory',async t=>{
  const {folder,assets,request}=await fixture(t)
  fs.mkdirSync(join(folder,'原稿.assets'))
  fs.writeFileSync(join(folder,'原稿.assets','xx.md'),'旧访谈')
  fs.writeFileSync(join(assets,'图片 1.png'),Buffer.from('89504e470d0a1a0a','hex'))
  fs.writeFileSync(join(assets,'参考.pdf'),'%PDF-1.7')
  fs.writeFileSync(join(assets,'数据.csv'),'姓名,城市')
  fs.writeFileSync(join(assets,'损坏.txt'),Buffer.from([0xff]))
  const {scope,materials}=await request('materials')
  assert.equal(materials.length,6)
  const read=name=>request('material',{scope,name})
  await assert.rejects(read('xx.md'),{status:409})
  assert.equal((await read('./assets/xx.md')).text,'原始访谈')
  assert.equal((await read('原稿.assets/xx.md')).text,'旧访谈')
  assert.equal((await read('数据.csv')).text,'姓名,城市')
  await assert.rejects(read('损坏.txt'),{status:415})
  for (const file of ['图片 1.png','参考.pdf']) assert.equal((await read(file)).path,join(assets,file))
})

test('moving a binding expires old scopes and unbinding immediately revokes access',async t=>{
  const {app,home,threadId,task,root,request}=await fixture(t)
  const old=await request('materials')
  const next=join(root,'新任务')
  fs.mkdirSync(join(next,'assets'),{recursive:true})
  fs.writeFileSync(join(next,'提纲.md'),'另一个任务')
  fs.writeFileSync(join(next,'assets','xx.md'),'新的资料')
  await bind(app,next)
  const name='xx.md'
  await assert.rejects(request('material',{scope:old.scope,name}),{status:409})
  const {scope}=await request('materials')
  assert.notEqual(scope,old.scope)
  assert.equal((await request('material',{scope,name})).text,'新的资料')
  app.library.unbind(task,threadId)
  assert.equal(managedReferences(home,{action:'material',threadId,scope,name}),undefined)
})

test('managed diff can revise its own pending text by ID, ignoring late replies after review',async t=>{
  const {task,v,threadId,cli}=await fixture(t)
  const version=v.doc.synced
  const diff=(id,from,to,token='')=>({id,text:'```diff\n@@ '+version+' '+token+' @@\n-'+from+'\n+'+to+'\n```'})
  task.collect(threadId,[diff('first','','一稿')])
  const read=()=>cli(['pending',version]).pendingEdits
  const [old]=read()
  assert.equal(old.after,'一稿')
  task.collect(threadId,[diff('second','一','二',old.id)])
  const [current]=read()
  assert.equal(current.after,'二稿')
  assert.equal(read().length,1)
  assert.equal(task.state().text,'')
  task.decide({ids:[current.id],version:task.state().version,decision:'accept'})
  task.collect(threadId,[diff('third','二','三',current.id)])
  assert.equal(task.state().text,'二稿')
  assert.deepEqual(task.state().suggestions,[])
})
