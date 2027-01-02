import {syncBuiltinESMExports} from 'node:module'
import test from 'node:test'
import assert from './workbench-assert.mjs'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { Failure } from '../service/library.mjs'
import { listMaterials } from '../service/materials.mjs'
import { openDraft } from './folder-actions.mjs'

function setup(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'forma-move-')))
  const home=join(root,'profile'), destination=join(root,'归档'), events=[]
  fs.mkdirSync(destination)
  const bridge={async checkOrdinary(){},async projects(){return []},async close(){}}
  function start() {
    const app=new Workbench({home,bridge,notify:event=>events.push(event)})
    app.origin='http://127.0.0.1:12345'
    app.addresses.pin(12345)
    return app
  }
  let app=start()
  t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true})})
  async function open(threadId) {
    if (!threadId) return openDraft(app)
    await app.fromThread({action:'open',threadId})
    return app.current
  }
  const restart=async()=>{await app.close();app=start();return app}
  const request=(v,op,body)=>app.request(v,op,{documentId:v.doc.id,version:app.state(v).version,...body})
  const key=async(v,target=v,op='folders')=>{
    const {folders}=await request(v,op)
    return folders.find(f=>f.name===target.workspace.name).key
  }
  async function ask(v,op,body) {
    const before=events.length
    assert.deepEqual(await request(v,op,body),{ok:true})
    const prompt=events.slice(before).find(e=>e.event==='chooseMove')?.move
    assert(prompt?.token)
    assert.equal(prompt.folder,op==='movefolder')
    return prompt
  }
  const moveDoc=(v,name=v.doc.name)=>ask(v,'movedocument',{name})
  const moveFolder=async(v,target=v,op)=>ask(v,'movefolder',{folderKey:await key(v,target,op)})
  const decide=(prompt,path=destination,choice='move')=>app.command({
    action:'resolveMove',path,decision:{token:prompt.token,choice}
  })
  return {app,root,destination,open,restart,request,key,events,moveDoc,moveFolder,decide}
}

const read=file=>fs.readFileSync(file,'utf8')
const exists=file=>fs.existsSync(file)
const rejected=promise=>assert.rejects(promise,error=>error instanceof Failure && error.status>=400 && error.status<500)

test('moving a task keeps its files, materials, URL and chat together after restart',async t=>{
  const {app,destination,open,restart,moveFolder,decide}=setup(t)
  const v=await open(), thread=v.task.data.current, url=v.url, original=v.workspace.folder
  const target=join(destination,v.workspace.name), first=v.doc.name
  fs.mkdirSync(join(original,'assets'))
  fs.writeFileSync(join(original,'assets','依据.txt'),'资料')
  const active=v.workspace.select('正文',true)
  active.suggest(active.synced,[{before:'',after:'首段'}])
  const prompt=await moveFolder(v)
  assert.equal(prompt.path,original)
  await decide(prompt)
  assert(!exists(original))
  assert(exists(join(target,first)))
  assert.equal(read(join(target,'assets','依据.txt')),'资料')
  assert.equal(v.doc.path,join(target,'正文.md'))
  assert.equal(v.url,url)
  assert.equal(app.current,v)
  const next=await restart(), restored=await open(thread)
  assert.equal(restored.url,url)
  assert.equal(restored.workspace.folder,target)
  assert.equal(restored.doc.id,active.id)
  assert.equal(next.state(restored).suggestions[0].after,'首段')
  assert.equal(next.list().drafts.length,0)
})

test('moving a nested task retires only the outer selections and transfers previously registered reviews',async t=>{
  const {app,open,moveFolder,decide,destination,request,restart}=setup(t)
  const outer=await open(), inner=await open(), other=await open()
  const original=outer.doc, folder=join(outer.workspace.folder,'专题')
  fs.mkdirSync(join(folder,'assets'),{recursive:true})
  fs.writeFileSync(join(folder,'assets','依据.txt'),'素材')
  fs.writeFileSync(join(folder,'A.md'),'单独任务')
  fs.writeFileSync(join(folder,'B.md'),'[依据](assets/依据.txt)')
  fs.writeFileSync(join(folder,'C.md'),'未打开')
  inner.workspace.bind(folder)
  other.workspace.bind(folder)
  const [{key}]=outer.workspace.list().directories
  const selected=outer.workspace.select('B.md',false,key)
  selected.suggest(selected.synced,[{before:'[依据]',after:'[材料]'}])
  const parent=outer.task.data.current, child=inner.task.data.current, second=other.task.data.current
  const moved=join(destination,'专题')
  await decide(await moveFolder(outer,inner))
  assert.deepEqual(outer.task.workspace.members,[original.id])
  assert(app.state(outer).empty)
  assert.equal(app.state(outer).taskPendingCount,0)
  await rejected(app.request(outer,'save',{documentId:selected.id,version:selected.state().version,text:'旧页'}))
  assert.equal(read(join(moved,'B.md')),'[依据](assets/依据.txt)')
  assert.equal(read(join(moved,'assets','依据.txt')),'素材')
  const verify=async view=>{
    assert.equal(view.workspace.folder,moved)
    assert.equal(view.doc.name,'A.md')
    assert.deepEqual((await request(view,'taskreview')).documents.map(d=>d.id),[selected.id])
    assert.equal((await listMaterials(view.doc,view.workspace)).items[0].referenceCount,1)
  }
  await verify(inner)
  await verify(other)
  assert(!app.library.index.some(d=>d.name==='C.md'))
  const next=await restart()
  const restored=await open(parent)
  // The only remaining file in the outer task is selected on explicit reopen.
  assert.equal(next.state(restored).id,original.id)
  assert.equal((await request(restored,'select',{name:original.name})).id,original.id)
  for (const thread of [child,second]) await verify(await open(thread))
})

test('a replacement at the moved path is never taken back during an index rollback',async t=>{
  const {app,open,moveDoc,decide,destination,restart}=setup(t)
  const view=await open(), source=view.doc.path, target=join(destination,view.doc.name)
  fs.writeFileSync(source,'原稿')
  const prompt=await moveDoc(view), rename=fs.renameSync
  const hook=t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===app.library.indexPath) {
      rename(target,target+'.saved')
      fs.writeFileSync(target,'另存')
      throw Error('index unavailable')
    }
    rename(from,to)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(decide(prompt),/重启/) }
  finally { hook.mock.restore(); syncBuiltinESMExports() }
  assert(!exists(source))
  assert.equal(read(target),'另存')
  assert.equal(read(target+'.saved'),'原稿')
  const next=await restart()
  assert.equal(next.library.index.find(d=>d.id===view.doc.id).path,source)
  assert(!exists(next.library.fileOperationPath))
})

test('an unavailable working copy cannot leave another live view editing the moved document',async t=>{
  const {app,open,moveDoc,decide,destination}=setup(t)
  const first=await open(), peer=await open(), original=first.doc
  peer.workspace.bind(first.workspace.folder)
  fs.writeFileSync(join(first.workspace.folder,'继续.md'),'原任务')
  const prompt=await moveDoc(first)
  const copy=join(first.task.cwd,'current.md'), rename=fs.renameSync
  const hook=t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===copy) throw Error('copy unavailable')
    rename(from,to)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(decide(prompt),/文件操作已完成/) }
  finally { hook.mock.restore(); syncBuiltinESMExports() }
  for (const view of [first,peer]) {
    assert.equal(view.doc.name,'继续.md')
    assert.equal(app.state(view).text,'原任务')
    assert.match(read(join(view.task.cwd,'current.md')),/原任务/)
    await rejected(app.request(view,'save',{documentId:original.id,text:'旧副本',version:original.state().version}))
  }
  assert.equal(read(join(destination,original.name)),'')
})

test('moving another task by its recent or all-tasks key never switches the originating page',async t=>{
  const {app,root,open,key,request,moveFolder,decide}=setup(t)
  const target=await open(), source=await open(), active=source.doc.path
  const old=target.workspace.folder, name=target.workspace.name
  const staleKey=await key(source,target)
  await rejected(request(source,'movefolder',{folderKey:old}))
  await rejected(request(target,'movefolder',{folderKey:staleKey}))
  for (const op of ['folders','tasks']) {
    const parent=join(root,op)
    fs.mkdirSync(parent)
    const prompt=await moveFolder(source,target,op)
    assert.equal(prompt.path,target.workspace.folder)
    await decide(prompt,parent)
    assert.equal(target.workspace.folder,join(parent,name))
    assert.equal(source.doc.path,active)
    assert.equal(app.current,source)
  }
  await rejected(request(source,'movefolder',{folderKey:staleKey}))
  assert(!exists(old))
})

test('moving the original document transfers pending review and keeps both task conversations and assets in place',async t=>{
  const {app,open,restart,request,moveDoc,decide}=setup(t)
  const from=await open(), original=from.doc, id=original.id, old=original.path
  const folder=from.workspace.folder, thread=from.task.data.current
  fs.mkdirSync(join(folder,'assets'))
  fs.writeFileSync(join(folder,'assets','共享.txt'),'共享')
  fs.writeFileSync(join(folder,'相邻.md'),'原任务')
  const {version}=await app.fromThread({action:'read',threadId:thread})
  const edits=[{before:'',after:'建议内容'}]
  await app.fromThread({action:'suggest',threadId:thread,version,edits})
  const to=await open(), other=to.task.data.current, active=to.doc.id
  if (to.doc.name===original.name) await request(to,'renamedocument',{previous:to.doc.name,name:'目标文档'})
  const prompt=await moveDoc(from)
  assert.equal(prompt.path,old)
  await decide(prompt,to.workspace.folder)
  assert(!exists(old))
  assert.equal(read(join(folder,'assets','共享.txt')),'共享')
  assert(!exists(join(to.workspace.folder,'assets','共享.txt')))
  assert.equal(from.doc.name,'相邻.md')
  assert.equal(to.doc.id,active)
  assert.equal(from.task.data.current,thread)
  assert.equal(to.task.data.current,other)
  await rejected(app.request(from,'save',{documentId:id,text:'旧窗口'}))
  await rejected(app.fromThread({action:'suggest',threadId:thread,version,edits}))
  const next=await restart(), source=await open(thread), receiver=await open(other)
  assert.equal(next.state(source).text,'原任务')
  assert.equal(receiver.doc.id,active)
  const list=await request(receiver,'documents')
  assert.equal(list.documents.find(f=>f.name===original.name).pending,1)
  const moved=await request(receiver,'select',{name:original.name})
  assert.equal(moved.id,id)
  assert.equal(moved.suggestions[0].after,'建议内容')
  await request(receiver,'decide',{decision:'accept',ids:[moved.suggestions[0].id]})
  assert.equal(read(join(receiver.workspace.folder,original.name)),'建议内容')
  assert.equal(read(source.doc.path),'原任务')
})

test('a cross-task move to a subdirectory transfers review before anyone opens the file',async t=>{
  const {app,open,restart,request,moveDoc,decide}=setup(t)
  const from=await open(), to=await open()
  const original=from.workspace.select('提纲.md',true), other=to.workspace.select('提纲.md',true)
  const source=from.task.data.current, receiver=to.task.data.current
  const dir=join(to.workspace.folder,'章节','二稿')
  fs.mkdirSync(dir,{recursive:true})
  const text='开头\n\n结尾\n\n[参考](assets/共享.txt)'
  fs.mkdirSync(join(from.workspace.folder,'assets'))
  const asset=join(from.workspace.folder,'assets','共享.txt')
  fs.writeFileSync(asset,'共享素材')
  await request(from,'save',{text})
  original.suggest(original.synced,[{before:'开头',after:'引言'},{before:'结尾',after:'小结'}],source)
  other.suggest(other.synced,[{before:'',after:'同名原稿的建议'}],receiver)
  const ids=original.state().suggestions.map(s=>s.id)
  const before=[from,to].map(v=>app.state(v).materialRevision)
  await assert.rejects(decide(await moveDoc(from),to.workspace.folder),{status:409})
  assert.deepEqual([from,to].map(v=>app.state(v).materialRevision),before)
  assert.equal(app.state(from).taskPendingCount,2)
  assert.equal(app.state(to).taskPendingCount,1)
  await decide(await moveDoc(from),dir)
  for (const [i,v] of [from,to].entries()) assert.notEqual(app.state(v).materialRevision,before[i])
  assert.equal(app.state(from).taskPendingCount,0)
  assert.deepEqual((await request(from,'taskreview')).documents,[])
  assert.equal(from.task.data.current,source)
  assert.equal(read(asset),'共享素材')
  const moved=join(dir,original.name)
  assert.equal(read(moved),text)
  const verify=async (service,view)=>{
    assert.equal(service.state(view).taskPendingCount,3)
    const {scope,documents}=await request(view,'taskreview')
    assert.equal(documents.length,2)
    const item=documents.find(d=>d.id===original.id)
    assert.equal(item.name,'章节/二稿/提纲.md')
    assert.deepEqual(item.items.map(s=>s.id),ids)
    assert.equal(view.doc.id,other.id)
    assert.equal(view.task.data.current,receiver)
    return {scope,selection:[{id:item.id,name:item.name,version:item.version,ids}]}
  }
  await verify(app,to)
  const next=await restart(), restored=await open(receiver)
  const selection=await verify(next,restored)
  const result=await request(restored,'taskdecide',{...selection,decision:'accept'})
  assert.equal(result.processed,2)
  assert.equal(read(moved),'引言\n\n小结\n\n[参考](assets/共享.txt)')
  assert.equal(read(other.path),'')
  assert.equal(next.state(restored).taskPendingCount,1)
  assert.equal(restored.doc.id,other.id)
})

for (const origin of ['outside','parent']) {
  test('moving from the '+origin+' task only counts the draft in the closest nested task',async t=>{
    const {app,open,moveDoc,decide,request}=setup(t)
    const outer=await open(), inner=await open(), sibling=await open()
    const from=origin==='parent' ? outer : await open()
    const folder=join(outer.workspace.folder,'专题'), sub=join(folder,'章节')
    fs.mkdirSync(sub,{recursive:true})
    inner.workspace.bind(folder)
    sibling.workspace.bind(folder)
    const doc=from.doc
    doc.suggest(doc.synced,[{before:'',after:'移入稿'}])
    await decide(await moveDoc(from),sub)
    for (const v of [inner,sibling]) {
      assert.equal(app.state(v).taskPendingCount,1)
      assert.deepEqual((await request(v,'taskreview')).documents.map(d=>d.id),[doc.id])
    }
    assert.equal(app.state(outer).taskPendingCount,0)
    assert.deepEqual((await request(outer,'taskreview')).documents,[])
  })
}

test('Files can move a pending draft into an offline task without enrolling its neighbors',async t=>{
  const {app,events,restart}=setup(t)
  const source=app.library.newDocument(), target=app.library.newDocument()
  const sub=join(target.workspace.folder,'章节')
  fs.mkdirSync(sub)
  const loose=join(sub,'未登记.md')
  fs.writeFileSync(loose,'原文')
  const neighbor=app.library.open({path:loose})
  neighbor.suggest(neighbor.synced,[{before:'原文',after:'其他建议'}])
  source.suggest(source.synced,[{before:'',after:'移入稿'}])
  const next=await restart()
  const manage=(path,operation)=>next.command({action:'manageFile',file:{path,operation,folder:false}})
  const {url}=await manage(target.path,'open')
  const file=next.resolveView(new URL(url).pathname.split('/')[2])
  assert.equal(next.state(file).taskPendingCount,0)
  await manage(source.path,'move')
  await next.command({action:'resolveMove',path:sub,decision:{token:events.at(-1).move.token,choice:'move'}})
  assert.equal(next.state(file).taskPendingCount,1)
  const {documents}=await next.request(file,'taskreview',{documentId:target.id})
  assert.deepEqual(documents.map(d=>d.id),[source.id])
  assert.equal(next.views.size,0)
})

test('moving a background document keeps the editor in place and moving the last leaves a usable empty task',async t=>{
  const {app,destination,open,restart,request,moveDoc,decide}=setup(t)
  const v=await open(), current=v.doc, thread=v.task.data.current, folder=v.workspace.folder
  fs.writeFileSync(join(folder,'另存.markdown'),'未打开的文档')
  await decide(await moveDoc(v,'另存.markdown'))
  assert.equal(read(join(destination,'另存.markdown')),'未打开的文档')
  assert.equal(v.doc.id,current.id)
  await decide(await moveDoc(v))
  assert(app.state(v).empty)
  assert.deepEqual(fs.readdirSync(folder),[])
  const next=await restart(), restored=await open(thread)
  assert(next.state(restored).empty)
  assert.equal(restored.workspace.folder,folder)
  const fresh=await request(restored,'create',{name:current.name})
  assert.notEqual(fresh.id,current.id)
  assert(exists(join(destination,current.name)))
})

test('only a native single-use decision can move a file, and cancellation leaves all files untouched',async t=>{
  const {app,destination,open,request,events,moveDoc,decide}=setup(t)
  const v=await open(), path=v.doc.path
  await rejected(request(v,'movedocument',{name:v.doc.name,path:destination}))
  assert(!events.some(e=>e.event==='chooseMove'))
  const prompt=await moveDoc(v)
  const decision={token:prompt.token,choice:'move'}
  await rejected(app.request(v,'resolveMove',{path:destination,decision}))
  await rejected(app.fromThread({threadId:v.task.data.current,action:'resolveMove',path:destination,decision}))
  await rejected(app.command({action:'resolveRename',decision:{token:prompt.token,choice:'rename'}}))
  await rejected(decide({token:randomUUID()}))
  await app.command({action:'resolveMove',decision:{token:prompt.token,choice:'cancel'}})
  await rejected(decide(prompt))
  assert(exists(path))
  assert.deepEqual(fs.readdirSync(destination),[])
})

test('moving a legacy flat draft only grants access to that file, including after restart',async t=>{
  const {app,destination,moveDoc,decide,request,restart}=setup(t)
  const path=join(app.library.localDraftsPath,'旧文档.md')
  fs.writeFileSync(path,'历史稿件')
  fs.writeFileSync(join(destination,'未选中.md'),'其他内容')
  await app.command({action:'open',path})
  const v=app.current
  assert(!v.task.workspace)
  await decide(await moveDoc(v))
  const check=async view=>{
    assert.equal(view.doc.path,join(destination,'旧文档.md'))
    assert.equal(view.workspace.folder,destination)
    assert(!view.workspace.bound)
    assert.deepEqual((await request(view,'documents')).documents.map(d=>d.name),['旧文档.md'])
    await rejected(request(view,'movedocument',{name:'未选中.md'}))
  }
  await check(v)
  const next=await restart()
  await check(next.resolveView(v.key))
})

test('a bound task cannot attach unrelated materials to a separately opened file during a move',async t=>{
  const {app,root,destination,open,moveDoc,decide}=setup(t)
  const dir=join(root,'稿件'), path=join(dir,'正文.md')
  fs.mkdirSync(dir)
  fs.writeFileSync(path,'原文')
  fs.mkdirSync(join(destination,'正文.assets'))
  await app.command({action:'open',path})
  const loose=app.current, task=await open()
  task.workspace.bind(dir)
  assert.equal(loose.doc.id,task.doc.id)
  await rejected(decide(await moveDoc(task)))
  assert.equal(loose.doc.path,path)
  assert.equal(read(path),'原文')
})

test('existing destinations, recursive moves and failed index writes preserve the source and never replace a sibling',async t=>{
  const {app,destination,open,moveDoc,moveFolder,decide}=setup(t)
  const v=await open(), source=v.doc.path, folder=v.workspace.folder
  const file=join(destination,v.doc.name), dir=join(destination,v.workspace.name)
  fs.writeFileSync(file,'保留')
  fs.mkdirSync(dir)
  await rejected(decide(await moveDoc(v)))
  await rejected(decide(await moveFolder(v)))
  await rejected(decide(await moveFolder(v),folder))
  await rejected(decide(await moveDoc(v),app.library.draftsPath))
  assert.equal(read(file),'保留')
  assert.deepEqual(fs.readdirSync(dir),[])
  fs.writeFileSync(join(folder,'相邻.md'),'原文')
  const index=app.library.indexPath, before=read(index), prompt=await moveDoc(v)
  app.library.indexPath=join(destination,'不存在','library.json')
  await assert.rejects(decide(prompt,dir))
  app.library.indexPath=index
  assert.equal(read(index),before)
  assert.equal(v.doc.path,source)
  assert.equal(read(join(folder,'相邻.md')),'原文')
  assert.equal(read(source),'')
  assert.deepEqual(fs.readdirSync(dir),[])
})

test('a native picker cannot move a replacement file or folder at the same path',async t=>{
  const {destination,open,moveDoc,moveFolder,decide}=setup(t)
  const v=await open(), path=v.doc.path, folder=v.workspace.folder
  const doc=await moveDoc(v)
  fs.renameSync(path,path+'.bak')
  fs.writeFileSync(path,'')
  await rejected(decide(doc))
  const task=await moveFolder(v)
  fs.renameSync(folder,folder+' 旧')
  fs.mkdirSync(folder)
  fs.writeFileSync(path,'')
  await rejected(decide(task))
  assert(exists(path))
  assert.deepEqual(fs.readdirSync(destination),[])
})

test('background rename targets only the chosen Markdown file and preserves its suffix and pending review',async t=>{
  const {open,request}=setup(t)
  const v=await open(), folder=v.workspace.folder, current=v.doc
  const rename=(targetName,name)=>request(v,'renamedocument',{targetName,previous:targetName,name})
  fs.writeFileSync(join(folder,'采访.markdown'),'记录')
  await rename('采访.markdown','素材')
  assert.equal(v.doc.id,current.id)
  assert.equal(read(join(folder,'素材.markdown')),'记录')
  const doc=v.workspace.select('素材.markdown')
  doc.suggest(doc.synced,[{before:'记录',after:'现场记录'}])
  v.workspace.select(current.name)
  await rejected(rename(doc.name,current.name))
  await rename(doc.name,'整理')
  assert.equal(v.doc.id,current.id)
  const moved=await request(v,'select',{name:'整理.markdown'})
  assert.equal(moved.id,doc.id)
  assert.equal(moved.suggestions[0].after,'现场记录')
})

test('move and rename reject sibling access from a loose file, links and paths outside the task',async t=>{
  const {app,root,destination,open,request,moveDoc,decide}=setup(t)
  const v=await open(), dir=v.workspace.folder, outside=join(root,'外部.md')
  fs.writeFileSync(outside,'保留')
  fs.symlinkSync(outside,join(dir,'链接.md'))
  fs.linkSync(outside,join(dir,'硬链接.md'))
  const denied=async(view,name)=>{
    await rejected(request(view,'movedocument',{name}))
    await rejected(request(view,'renamedocument',{targetName:name,previous:name,name:'新名称'}))
  }
  for (const name of [outside,'../外部.md','链接.md','硬链接.md']) await denied(v,name)
  fs.writeFileSync(join(root,'单篇.md'),'单篇')
  await app.command({action:'open',path:join(root,'单篇.md')})
  const loose=app.current
  assert(!loose.workspace.bound)
  fs.writeFileSync(join(root,'邻居.md'),'邻居')
  await denied(loose,'邻居.md')
  fs.writeFileSync(join(destination,'另一篇.md'),'未授权')
  await decide(await moveDoc(loose))
  assert.equal(loose.doc.path,join(destination,'单篇.md'))
  assert.equal(read(loose.doc.path),'单篇')
  const list=await request(loose,'documents')
  assert(!list.bound)
  assert.deepEqual(list.documents.map(f=>f.name),['单篇.md'])
  await denied(loose,'另一篇.md')
  assert.equal(read(join(root,'邻居.md')),'邻居')
  assert.equal(read(outside),'保留')
})

test('renaming another task requires native confirmation and never renames the current task',async t=>{
  const {app,open,key,request,events}=setup(t)
  const other=await open(), v=await open(), dir=v.workspace.folder, original=other.workspace.folder
  const folderKey=await key(v,other,'tasks')
  const ask=async()=>{
    await request(v,'renamefolder',{folderKey,previous:other.workspace.name,name:'新任务'})
    assert.equal(events.at(-1).event,'confirmRename')
    const prompt=events.at(-1).rename
    assert.equal(prompt.path,original)
    assert.equal(prompt.name,'新任务')
    return prompt.token
  }
  const resolve=(token,choice)=>app.command({action:'resolveRename',decision:{token,choice}})
  const token=await ask()
  await resolve(token,'cancel')
  await rejected(resolve(token,'rename'))
  assert(exists(original))
  await resolve(await ask(),'rename')
  assert.equal(other.workspace.name,'新任务')
  assert(exists(other.doc.path))
  assert(!exists(original))
  assert.equal(v.workspace.folder,dir)
  assert.equal(app.current,v)
})

test('moved task pages recheck only their own project without losing history or changing recency',async t=>{
  const {app,open,restart,moveFolder,decide,destination}=setup(t)
  const v=await open(), copy=v.task.cwd, original=v.workspace.folder
  const project={id:'work',path:original}, moved={id:'work',path:destination}
  app.bridge.create=async()=>randomUUID()
  for (let i=0;i<2;i++) await app.connect(v,'new',{kind:'readonly',project})
  const order=v.task.data.sessions.map(s=>s.id)
  const [current,other]=order, key=v.key, otherKey=v.keyFor(other), url=v.url
  const ownCopy=v.task.directoryFor(v.task.data.sessions[0])
  assert.notEqual(ownCopy,copy)
  v.task.data.sessions[0].desktop={previousProjectId:'prior'}
  v.task.data.sessions[0].seen.push('old-turn')
  v.task.persist()
  await decide(await moveFolder(v))
  assert.equal(v.workspace.folder,join(destination,v.workspace.name))
  assert.equal(v.task.cwd,copy)
  const checks=[]
  app.bridge.verify=async request=>{
    checks.push(request)
    return {project:moved,desktopReadOnly:true}
  }
  app.bridge.read=async()=>{throw Object.assign(Error(),{code:'CWD_CHANGED'})}
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  app.poll()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(v.session.retrying,true)
  assert.equal(v.watching.size,0)
  t.mock.timers.tick(1500)
  await app.pageState(v,key,false)
  assert.equal(checks.length,0)
  await app.pageState(v,key,true)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(v.session.status,'connected')
  assert.equal(v.url,url)
  assert.deepEqual(v.task.data.sessions[1].project,project)
  assert.equal((await app.pageState(v,otherKey,true)).session.status,'connected')
  assert.deepEqual(checks.map(c=>[c.threadId,c.project,c.cwd,c.current]),
    [[current,project,ownCopy,true],[other,project,copy,false]])
  const next=await restart()
  const restored=next.resolveView(key)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(restored.url,url)
  assert.equal(restored.task.data.current,current)
  assert.deepEqual(restored.task.data.sessions.map(s=>s.id),order)
  assert.deepEqual(restored.task.data.sessions[0].seen,['old-turn'])
  assert.equal(restored.task.data.sessions[0].desktop,undefined)
  assert.deepEqual(restored.task.data.sessions[1].project,moved)
  assert.deepEqual(checks.at(-1).project,moved)
})

test('a failed directory refresh keeps the saved binding and stops the reader',async t=>{
  const {app,open,restart}=setup(t)
  const v=await open(), project={id:'work',path:v.workspace.folder}
  app.bridge.create=async()=>randomUUID()
  await app.connect(v,'new',{kind:'readonly',project})
  const id=v.task.data.current, key=v.key, next=await restart(), forgotten=[]
  next.bridge.forget=id=>forgotten.push(id)
  next.bridge.verify=async()=>({project:{...project,path:'/changed'}})
  const task=next.library.sessionOwner(v.task.id), file=task.metadata, before=read(file)
  task.metadata=join(file,'unwritable')
  const restored=next.resolveView(key)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(restored.session.status,'offline')
  assert.deepEqual(forgotten,[id])
  assert.deepEqual(task.data.sessions[0].project,project)
  assert.equal(read(file),before)
  assert(!restored.watching.has(id))
})

for (const scenario of ['original','replacement','newer index','parent replaced','permission denied','continue editing']) test('restart after interrupted move with '+scenario,async t=>{
  const {app,open,moveDoc,decide,restart}=setup(t)
  const from=await open(), to=await open(), doc=from.workspace.select('转交.md',true)
  const source=doc.path, target=join(to.workspace.folder,doc.name)
  const thread=from.task.data.current, receiver=to.task.data.current
  doc.suggest(doc.synced,[{before:'',after:'保留建议'}])
  const prompt=await moveDoc(from)
  const rename=fs.renameSync
  // Lose both the index commit and the attempt to roll back on disk.
  const hook=t.mock.method(fs,'renameSync',(a,b)=>{
    if (b===app.library.indexPath || b===source) throw new Error('interrupted')
    rename(a,b)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(decide(prompt,to.workspace.folder),/关联未能保存/) }
  finally {
    hook.mock.restore()
    syncBuiltinESMExports()
  }
  assert(exists(target))
  assert(!exists(source))
  if (scenario==='replacement') {
    fs.renameSync(target,target+'.old')
    fs.writeFileSync(target,'无关文档')
  }
  if (scenario==='newer index') fs.appendFileSync(app.library.indexPath,'\n')
  if (scenario==='parent replaced') {
    fs.renameSync(to.workspace.folder,to.workspace.folder+'.old')
    fs.writeFileSync(to.workspace.folder,'普通文件')
  }
  if (scenario==='continue editing') {
    const before=read(app.library.indexPath)
    assert.throws(()=>app.library.open({docId:to.doc.id}),/重启/)
    const metadata=read(to.task.metadata)
    assert.throws(()=>app.library.bindSession(to.task,{id:randomUUID(),kind:'ordinary'}),/重启/)
    assert.throws(()=>app.library.select(to.task,to.task.workspace),/重启/)
    const name='中断后新建.md'
    await assert.rejects(app.request(to,'create',{documentId:to.doc.id,name}),/重启/)
    assert(!exists(join(to.workspace.folder,name)))
    assert.throws(()=>to.task.attach(randomUUID()),/重启/)
    assert.equal(read(to.task.metadata),metadata)
    let starts=0
    app.bridge.ordinaryProject=async()=>undefined
    app.bridge.create=async()=>{ starts++; return randomUUID() }
    await assert.rejects(app.request(to,'session',{action:'new',kind:'readonly',documentId:to.doc.id}),/重启/)
    assert.equal(starts,0)
    assert.equal(to.task.data.current,receiver)
    assert.equal(read(app.library.indexPath),before)
  }
  const stat=fs.lstatSync
  const denied=t.mock.method(fs,'lstatSync',(file,...rest)=>{
    if (scenario==='permission denied' && file===target) throw Object.assign(new Error('denied'),{code:'EACCES'})
    return stat(file,...rest)
  })
  syncBuiltinESMExports()
  let next
  try { next=await restart() }
  finally {
    denied.mock.restore()
    syncBuiltinESMExports()
  }
  assert(!exists(next.library.fileOperationPath))
  if (!['original','continue editing'].includes(scenario)) {
    assert.equal(next.library.index.find(r=>r.id===doc.id).path,source)
    assert((await open()).doc.path)
    return
  }
  assert.equal(next.library.index.find(r=>r.id===doc.id).path,target)
  const original=await open(thread), destination=await open(receiver)
  assert.notEqual(original.doc.id,doc.id)
  assert(!original.task.workspace.members.includes(doc.id))
  assert(destination.task.workspace.members.includes(doc.id))
  assert.equal(destination.workspace.select(doc.name).data.pending.length,1)
})
