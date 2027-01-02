import test from 'node:test'
import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {promises as fs} from 'node:fs'
import {dirname, join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {Workbench} from '../service/workbench.mjs'
import {managedReferences} from '../service/material-reader.mjs'
import {serve} from '../service/http.mjs'
import {taskFolders} from '../service/recent-folders.mjs'
import { openDraft } from './folder-actions.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-catalog-')))
  const home=join(root,'home'), events=[], calls=[]
  const bridge={
    async checkOrdinary() { calls.push('check') },
    async create() { calls.push('create'); return randomUUID() },
    async verify() { calls.push('verify') },
    async projects() { calls.push('projects'); return [] },
    async read() { calls.push('read'); return {turns:[]} },
    async close() {}
  }
  const start=()=>new Workbench({home,bridge,notify:e=>events.push(e),trash:({file})=>renameSync(file,join(root,'trash'))})
  let app=start(),server
  async function restart() {
    server?.closeAllConnections()
    if (server) await new Promise(done=>server.close(done))
    await app.close()
    app=start()
    server=await serve(app)
    return app
  }
  t.after(async()=>{
    server?.closeAllConnections()
    server?.close()
    await app.close()
    rmSync(root,{recursive:true,force:true})
  })
  return {root,app,events,calls,restart}
}

const list=async app=>(await app.command({action:'allFiles'})).folders
const manage=(app,path,operation,folder=false,name)=>app.command({action:'manageFile',file:{path,operation,folder,name}})
const session=(app,doc,choice,options)=>app.command({action:'manageFile',file:{
  path:doc.path,docId:doc.id,folder:false,operation:choice ? 'launch' : 'sessions',choice,...options
}})
const preview=(app,doc)=>app.command({action:'manageFile',file:{
  path:doc.path,docId:doc.id,folder:false,operation:'preview'
}})

test('the file window requires an explicit choice when the primary chat is archived, even with active history',async t=>{
  const {app,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const task=app.library.newDocument()
  const first=randomUUID(), second=randomUUID(), archived=randomUUID(), foreign=randomUUID()
  for (const id of [first,second,archived]) task.attach(id)
  const path=join(dirname(task.path),'目标.md')
  writeFileSync(path,'# 要带到右侧的文档')
  app.library.newDocument().attach(foreign)
  app.bridge.sessionLabels=async entries=>{
    assert.deepEqual(new Set(entries.map(s=>s.id)),new Set([first,second,archived]))
    return [first,foreign,archived,second].map(id=>({id,title:id===first ? '提纲' : '正文',project:'写作',archived:id===archived}))
  }
  const open=await manage(app,path,'open')
  const doc={id:open.docId,path}
  assert(open.hasFileSessions)
  const {fileSessions}=await session(app,doc)
  assert.deepEqual(fileSessions.map(s=>s.id),[second,first,archived])
  assert.equal(fileSessions[1].title,'提纲')
  assert.equal(fileSessions[1].project,'写作')
  assert.equal(fileSessions[2].archived,true)
  assert.notEqual(task.workspace?.activeId,doc.id)
  assert.equal(app.current,null)
  assert.equal(task.data.current,archived)
  assert.deepEqual(calls,[])
  await assert.rejects(session(app,doc,foreign))
  await assert.rejects(session(app,doc,'new'))
  await assert.rejects(session(app,{...doc,id:task.id},'recent'))
  const activeTab=url=>{
    const tab=url.searchParams.get('browserTabId')
    assert.match(tab,/^[\w-]{1,128}$/)
    assert.equal(url.searchParams.get('browserActive'),'true')
    return tab
  }
  const launch=async (choice,id)=>{
    const result=await session(app,doc,choice)
    const url=new URL(result.url)
    assert.equal(url.pathname,'/'+id)
    assert.equal(result.docId,doc.id)
    assert.equal(url.searchParams.get('browserUrl'),app.current.url)
    assert.equal(app.current.task.data.current,id)
    assert.equal(app.current.doc.path,path)
    assert.equal(app.current.doc.state().text,'# 要带到右侧的文档')
    return activeTab(url)
  }
  assert.equal((await preview(app,doc)).fileTarget,undefined)
  await assert.rejects(session(app,doc,'recent'),/已归档/)
  assert.equal(task.data.current,archived)
  assert.deepEqual(calls,[])
  const secondTab=await launch(second,second)
  assert.equal(task.workspace.activeId,doc.id)
  assert.equal(app.current.task,task)
  assert.deepEqual(calls,['verify'])
  const firstTab=await launch(first,first)
  assert.notEqual(firstTab,secondTab)
  assert.equal(await launch('recent',first),firstTab)
  const local=app.resolveView(new URL(open.url).pathname.split('/')[2])
  await app.request(local,'save',{documentId:doc.id,version:app.state(local).version,text:'最新修改'})
  assert.match(readFileSync(join(task.cwd,'current.md'),'utf8'),/scripts\/forma read/)
  assert.equal(managedReferences(app.library.home,{action:'read',threadId:first}).text,'最新修改')
  assert.equal(app.library.workbench(archived).workspace.activeId,task.id)
  await session(app,doc,'recent')
  assert.match(readFileSync(join(task.cwd,'current.md'),'utf8'),/scripts\/forma read/)
  assert.equal(managedReferences(app.library.home,{action:'read',threadId:first}).text,'最新修改')
  assert.equal(app.library.workbench(archived).workspace.activeId,task.id)
  const history=new URL((await session(app,doc,archived)).url)
  assert.equal(history.pathname,'/'+archived)
  assert.equal(history.searchParams.get('browserUrl'),open.url)
  assert.notEqual(activeTab(history),firstTab)
  assert.equal(activeTab(new URL((await session(app,doc,archived)).url)),activeTab(history))
  assert.equal(task.data.current,first)
  await manage(app,task.path,'open')
  assert.equal(activeTab(new URL((await session(app,task,first)).url)),firstTab)
  assert.equal(app.current.doc.path,task.path)
  assert(!calls.includes('create'))
})

function twoFileChats(t) {
  const {app,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const doc=app.library.newDocument()
  const current={id:randomUUID(),title:'正在讨论',project:'写作',archived:false}
  const recent={id:randomUUID(),title:'上次使用',project:'草稿',archived:false}
  const archived={id:randomUUID(),title:'归档',project:'写作',archived:true}
  const foreign={id:randomUUID(),title:'无关',project:'写作',archived:false}
  for (const row of [archived,current,recent]) doc.attach(row.id)
  app.bridge.sessionLabels=async()=>[foreign,archived,current,recent]
  app.bridge.listThreads=async()=>({threads:[current]})
  const checks=[]
  app.detectSession=async request=>{checks.push(request);return {threadId:current.id}}
  return {app,doc,calls,current,recent,archived,foreign,checks}
}

test('Files previews the actual launch target without activating it or reserving an open order',async t=>{
  const {app,doc,calls,current,recent}=twoFileChats(t)
  await manage(app,doc.path,'open')
  const order=app.openOrder, last=doc.data.current
  calls.length=0
  current.title='一条很长的会话名称'.repeat(18)
  const before=await preview(app,doc)
  assert.equal(before.hasFileSessions,true)
  assert.equal(before.fileTarget.id,current.id)
  assert.equal(before.fileTarget.title,current.title)
  assert.equal(before.fileTarget.project,current.project)
  assert.equal(before.url,undefined)
  assert.equal(app.openOrder,order)
  assert.equal(doc.data.current,last)
  assert.deepEqual(calls,[])
  const opened=await session(app,doc,'recent')
  assert.deepEqual(opened.fileTarget,before.fileTarget)
  assert.equal(new URL(opened.url).pathname,'/'+before.fileTarget.id)
  current.archived=true
  const next=await preview(app,doc)
  assert.equal(next.fileTarget,undefined)
  await assert.rejects(session(app,doc,'recent'),/已归档/)
  assert.equal(doc.data.current,current.id)
  assert.equal(new URL((await session(app,doc,recent.id)).url).pathname,'/'+recent.id)
})

test('Files previews the recent fallback and distinguishes new, unbound and unnamed sessions without creating chats',async t=>{
  const {app,doc,calls,current,recent}=twoFileChats(t)
  app.detectSession=async()=>({reason:'permission'})
  assert.equal((await preview(app,doc)).fileTarget.id,recent.id)
  recent.title=''
  assert((await preview(app,doc)).fileTarget.title.endsWith(recent.id.slice(-4)))
  recent.archived=current.archived=true
  const archive=await preview(app,doc)
  assert.equal(archive.hasFileSessions,true)
  assert.equal(archive.fileTarget,undefined)
  const empty=await preview(app,app.library.newDocument())
  assert.equal(empty.hasFileSessions,false)
  assert.equal(empty.fileTarget,undefined)
  assert.deepEqual(calls,[])
})

test('Files resolves each workbench of one record independently before and after a restart',async t=>{
  const {app,root,restart}=setup(t)
  const {library}=app, a=randomUUID(), b=randomUUID()
  const first=library.newDocument()
  first.attach(a)
  first.attach(b)
  const folder=join(root,'第二个目录'),path=join(folder,first.name)
  mkdirSync(folder)
  writeFileSync(path,'另一篇同名稿')
  const second=library.open({path})
  const nested=join(dirname(first.path),'章节')
  mkdirSync(nested)
  const inside=join(nested,first.name)
  writeFileSync(inside,'已登记的子稿')
  const member=library.open({path:inside})
  // These editors share a credential record, but not the subdirectory review scope.
  library.select(library.editorOwner(first,a),{folder:dirname(first.path),activeId:member.id,
    scopeOwner:member.id,members:[first.id,member.id]})
  assert.deepEqual((await session(app,first)).fileSessions.map(item=>item.id),[b,a])
  assert.deepEqual((await session(app,member)).fileSessions.map(item=>item.id),[a])
  library.select(library.editorOwner(first,b),{folder,activeId:second.id,members:[second.id]})
  const check=async target=>{
    for (const [doc,id,wrong] of [[first,a,b],[member,a,b],[second,b,a]]) {
      assert.equal((await manage(target,doc.path,'open')).hasFileSessions,true)
      assert.equal(target.fileSelection.threadId,id)
      assert.deepEqual((await session(target,doc)).fileSessions.map(item=>item.id),[id])
      assert.equal((await preview(target,doc)).fileTarget.id,id)
      await assert.rejects(session(target,doc,wrong),{status:409})
    }
    assert.equal(target.current,null)
    assert.equal(target.library.boards.get(a).workspace.activeId,member.id)
    assert.equal(target.library.boards.get(b).workspace.activeId,second.id)
  }
  await check(app)
  const next=await restart()
  await check(next)
  await manage(next,first.path,'open')
  assert.equal(new URL((await session(next,first,a)).url).pathname,'/'+a)
  assert.equal(next.current.doc.id,first.id)
  assert.equal(next.fileSelection.threadId,a)
  assert.equal(next.library.boards.get(b).workspace.activeId,second.id)
})

test('single-file workbenches sharing a record do not inherit one another’s files or an unselected sibling',async t=>{
  const {app,root}=setup(t)
  const [first,second,other]=['甲.md','乙.md','丙.md'].map(name=>{
    const path=join(root,name)
    writeFileSync(path,name)
    return app.library.open({path})
  })
  const a=randomUUID(), b=randomUUID()
  first.attach(a)
  first.attach(b)
  const select=doc=>app.library.select(app.library.editorOwner(first,a),{
    folder:root,single:true,activeId:doc.id,members:[doc.id]
  })
  select(second)
  assert.deepEqual((await session(app,first)).fileSessions.map(item=>item.id),[b])
  assert.deepEqual((await session(app,second)).fileSessions.map(item=>item.id),[a])
  assert.equal((await manage(app,other.path,'open')).hasFileSessions,false)
  assert.deepEqual((await session(app,other)).fileSessions,[])
  await manage(app,second.path,'open')
  app.bridge.sessionLabels=async()=>{select(first);return []}
  await assert.rejects(session(app,second,a),{status:409})
  assert.equal(app.current,null)
})

test('Files rejects an old preview after switching to a different file',async t=>{
  const {app,doc}=twoFileChats(t)
  const other=app.library.newDocument()
  app.bridge.sessionLabels=async()=>{
    await manage(app,other.path,'open')
    return []
  }
  await assert.rejects(preview(app,doc),/已变化/)
  assert.equal(app.fileSelection.doc,other)
})

test('Files prefers the selected Codex chat over a more recent binding, reuses its tab and respects explicit history',async t=>{
  const {app,doc,calls,current,recent,checks}=twoFileChats(t)
  const open=async choice=>new URL((await session(app,doc,choice)).url)
  const tab=(await open(current.id)).searchParams.get('browserTabId')
  await open(recent.id)
  await session(app,doc)
  assert.equal(checks.length,0)
  const chosen=await open('recent')
  assert.equal(chosen.pathname,'/'+current.id)
  assert.equal(chosen.searchParams.get('browserTabId'),tab)
  assert.equal(chosen.searchParams.get('browserActive'),'true')
  assert.equal(checks.length,2)
  assert(checks.every(c=>c.fileLaunch && !c.url))
  assert.deepEqual(new Set(checks[0].choices.map(c=>c.id)),new Set([current.id,recent.id]))
  assert.equal((await open(recent.id)).pathname,'/'+recent.id)
  assert.equal(checks.length,2)
  assert(!calls.includes('create'))
})

test('Files falls back to the recent unarchived chat when the Codex selection is not reliable',async t=>{
  const {app,doc,calls,current,recent,foreign,archived}=twoFileChats(t)
  const expectRecent=async()=>{
    const url=new URL((await session(app,doc,'recent')).url)
    assert.equal(url.pathname,'/'+recent.id)
    assert.equal(doc.data.current,recent.id)
  }
  for (const threadId of [foreign.id,archived.id,undefined]) {
    app.detectSession=async()=>({threadId})
    await expectRecent()
  }
  app.detectSession=async()=>{throw Error('permission')}
  await expectRecent()
  let read=0
  app.detectSession=async()=>({threadId:++read===1 ? current.id : foreign.id})
  await expectRecent()
  assert.equal(read,2)
  app.detectSession=async()=>({threadId:current.id})
  for (const result of [
    {threads:[current,{...foreign,title:current.title}]},
    {threads:[current],nextCursor:'more'},
    {threads:[{...current,project:'别的工程'}]}
  ]) {
    app.bridge.listThreads=async()=>result
    await expectRecent()
  }
  assert(!calls.includes('create'))
})

test('Files discards stale selection checks and never revives a binding removed during identification',async t=>{
  const {app,doc,current,calls}=twoFileChats(t)
  app.detectSession=async()=>{
    app.library.unbind(doc,current.id)
    return {threadId:current.id}
  }
  await assert.rejects(session(app,doc,'recent'),/已变化/)
  assert(!doc.data.sessions.some(s=>s.id===current.id))
  assert.deepEqual(calls,[])
})

test('switching to an unbound file while checking Codex cancels the original launch',async t=>{
  const {app,doc,current,calls}=twoFileChats(t)
  const other=app.library.newDocument()
  app.detectSession=async()=>{
    await manage(app,other.path,'open')
    return {threadId:current.id}
  }
  await assert.rejects(session(app,doc,'recent'),/已变化/)
  assert.equal(app.fileSelection.doc.id,other.id)
  assert.deepEqual(calls,[])
})

test('the file window can create the first chat using Codex defaults without granting a loose file’s parent',async t=>{
  const {app,root}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const path=join(root,'单篇.md')
  writeFileSync(path,'原稿')
  const doc=app.library.open({path})
  await manage(app,path,'open')
  let input
  app.bridge.create=async data=>{input=data;return randomUUID()}
  const result=await session(app,doc,'new-ordinary')
  const id=new URL(result.url).pathname.slice(1)
  assert.equal(input.kind,'ordinary')
  assert.notEqual(input.cwd,dirname(path))
  assert.notEqual(input.cwd,doc.cwd)
  assert(existsSync(input.cwd))
  assert.equal(app.library.ordinaryOwner(id)?.id,doc.id)
  await assert.rejects(session(app,doc,'new-ordinary'))
  assert.equal((await session(app,doc)).fileSessions[0].kind,'ordinary')
})

async function sharedProjectFile(t) {
  const {app,root}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const [extra,primary]=['01_forma','00_temp'].map(name=>({id:randomUUID(),name,path:join(root,name)}))
  const projects=[extra,primary], created=[]
  for (const p of projects) mkdirSync(p.path)
  app.bridge.projects=async ({allRoots}={})=>allRoots ? [extra,{...extra,path:primary.path},...projects.slice(1)] : projects
  app.bridge.create=async data=>{created.push(data);return randomUUID()}
  await app.command({action:'setDefaultProject',projectId:extra.id})
  const path=join(primary.path,'提纲.md')
  writeFileSync(path,'原稿')
  await list(app)
  const {docId}=await manage(app,path,'open')
  return {app,doc:{path,id:docId},projects,created}
}

test('Files prefers the primary root over a secondary default and reuses the binding after a tie appears',async t=>{
  const {app,doc,projects,created}=await sharedProjectFile(t)
  const [extra,primary]=projects
  let prompts=0
  app.chooseProject=async()=>{prompts++}
  const first=await session(app,doc,'new-ordinary')
  assert.equal(created[0].project.id,primary.id)
  assert.equal(created[0].cwd,primary.path)
  assert.equal(app.state(app.current).session.kind,'ordinary')
  projects.push({...primary,id:randomUUID()})
  assert.equal((await session(app,doc,'recent')).url,first.url)
  assert.equal(created.length,1)
  assert.equal(prompts,0)
  assert.equal(app.library.defaultProject.id,extra.id)
})

test('Files uses the matching default to break a tie between primary roots without prompting',async t=>{
  const {app,doc,projects,created}=await sharedProjectFile(t)
  const preferred={...projects[1],id:randomUUID()}
  projects.push(preferred)
  await app.command({action:'setDefaultProject',projectId:preferred.id})
  app.chooseProject=async()=>assert.fail('the default already identifies a primary root')
  await session(app,doc,'new')
  assert.deepEqual(created.map(c=>c.project.id),[preferred.id])
})

for (const [choice,kind] of [['new','readonly'],['new-ordinary','ordinary']]) {
  test('Files starts a fresh '+kind+' chat on the selected sibling and can resume the original draft',async t=>{
    const {app,calls}=setup(t)
    app.origin='http://127.0.0.1:12345'
    const original=randomUUID()
    await openDraft(app,original)
    const {task,workspace}=app.current, path=join(workspace.folder,'第二篇.md')
    const text='开头\n结尾'
    writeFileSync(path,text)
    const {docId,hasFileSessions}=await manage(app,path,'open')
    assert.equal(hasFileSessions,true)
    const doc={path,id:docId}
    const first=await session(app,doc,original,{hasFileSessions})
    const read=threadId=>app.fromThread({action:'read',threadId})
    const {version}=await read(original)
    await app.fromThread({action:'suggest',threadId:original,version,edits:[{before:'开头',after:'原会话的开头'}]})
    const [prior]=(await read(original)).pendingEdits

    const opened=await session(app,doc,choice,{hasFileSessions})
    const id=new URL(opened.url).pathname.slice(1)
    assert.notEqual(id,original)
    assert.notEqual(opened.browserUrl,first.browserUrl)
    assert.equal(opened.docId,docId)
    assert.equal(app.current.task,task)
    assert.equal(app.current.doc.path,path)
    assert.equal(app.state(app.current).session.kind,kind)
    assert.deepEqual((await session(app,doc)).fileSessions.map(s=>s.id),[id,original])
    if (kind==='ordinary') {
      const next=await read(id)
      assert.equal(next.text,text)
      assert.deepEqual(next.pendingEdits,[])
      await app.fromThread({action:'suggest',threadId:id,version:next.version,edits:[{before:'结尾',after:'新结尾'}]})
    } else {
      assert.equal(readFileSync(join(task.cwd,'current.md'),'utf8'),'VERSION '+version+'\n'+text)
      const reply={id:'reply',text:'```diff\n@@ '+version+' @@\n-结尾\n+新结尾\n```'}
      app.bridge.read=async threadId=>({turns:threadId===id ? [reply] : []})
      app.poll()
      await setImmediate()
    }
    assert.deepEqual(app.current.doc.pendingEdits(id).map(e=>e.after),['新结尾'])

    assert.equal((await session(app,doc,original,{hasFileSessions})).url,first.url)
    assert.equal(task.data.current,original)
    assert.deepEqual((await read(original)).pendingEdits,[prior])
    await app.fromThread({action:'suggest',threadId:original,version,
      edits:[{pendingId:prior.id,before:prior.after,after:'接着原会话改的开头'}]})
    assert.equal((await read(original)).pendingEdits[0].after,'接着原会话改的开头')
    assert.equal(calls.filter(c=>c==='create').length,1)
    assert.equal(readFileSync(path,'utf8'),text)
  })

  test('Files keeps comments through picker cancellation and only sends after an explicit request in '+kind,async t=>{
    const {app,doc,projects,created}=await sharedProjectFile(t)
    const [extra,primary]=projects, other={...primary,id:randomUUID()}
    projects.push(other)
    const prompts=[],sends=[]
    app.chooseProject=async prompt=>{prompts.push(prompt);return prompts.length===1 ? undefined : other.id}
    app.bridge.activeThreadIds=async ids=>new Set(ids)
    app.bridge.commentClient=async()=>({async call(method,params) {
      assert.equal(method,'thread/queue/add')
      sends.push(params)
      return {queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
    }})
    const documentId=doc.id, key=app.addresses.keyFor('file:'+documentId), local=app.resolveView(key,true)
    const items=[{id:'note',from:0,to:2,source:'原稿',text:'原稿',note:'请改成初稿'}]
    const saved=await app.pageRequest(local,key,'commentsave',{documentId,revision:0,items})
    assert.deepEqual(saved.items,items)

    assert.deepEqual(await session(app,doc,choice),{cancelled:true})
    assert.equal(created.length,0)
    assert.deepEqual((await session(app,doc)).fileSessions,[])
    assert.equal(app.fileSelection.doc.id,doc.id)
    assert.equal(readFileSync(doc.path,'utf8'),'原稿')
    assert.deepEqual(await app.pageRequest(local,key,'commentread',{documentId}),saved)
    await session(app,doc,choice)
    assert.equal(prompts.length,2)
    for (const prompt of prompts) {
      assert.equal(prompt.docId,doc.id)
      assert.equal(prompt.folder,primary.path)
      assert.deepEqual(new Set(prompt.projects.map(p=>p.id)),new Set([primary.id,other.id]))
    }
    assert.equal(created.length,1)
    assert.equal(created[0].project.id,other.id)
    const view=app.current, currentId=view.task.data.current, page=view.keyFor(currentId)
    assert.equal(app.state(view).session.kind,kind)
    assert.equal(app.library.defaultProject.id,extra.id)
    assert.deepEqual(await app.pageRequest(view,page,'commentread',{documentId}),saved)
    assert.equal(sends.length,0)

    const request={documentId,currentId,revision:saved.revision,target:'main'}
    assert.deepEqual((await app.pageRequest(view,page,'commentsend',request)).items,[])
    assert.equal(sends.length,1)
    assert.equal(sends[0].threadId,currentId)
    assert(sends[0].input[0].text.includes('提纲.md'))
    assert(sends[0].input[0].text.includes(items[0].note))
    assert.equal(readFileSync(doc.path,'utf8'),'原稿')
  })
}

test('Files keeps the existing chat when a new one is cancelled or fails and rejects a stale create menu',async t=>{
  const {app,doc,projects,created}=await sharedProjectFile(t)
  const create=()=>session(app,doc,'new-ordinary',{hasFileSessions:true})
  await assert.rejects(create(),/已变化/)
  const first=await session(app,doc,'new',{hasFileSessions:false})
  const id=app.current.task.data.current
  projects.push({...projects[1],id:randomUUID()})
  app.chooseProject=async()=>undefined
  assert.deepEqual(await create(),{cancelled:true})
  assert.equal(created.length,1)
  app.chooseProject=async()=>projects[1].id
  app.bridge.create=async()=>{throw Error('创建失败')}
  await assert.rejects(create(),/创建失败/)
  assert.equal(app.current.task.data.current,id)
  assert.equal(app.current.session.status,'connected')
  assert.deepEqual((await session(app,doc)).fileSessions.map(s=>s.id),[id])
  assert.equal((await session(app,doc,id)).url,first.url)
})

test('Files refuses a project removed while the picker is open without silently choosing the remaining project',async t=>{
  const {app,doc,projects,created}=await sharedProjectFile(t)
  const [extra,primary]=projects
  projects.push({...primary,id:randomUUID()})
  app.chooseProject=async()=>projects.pop().id
  await assert.rejects(session(app,doc,'new-ordinary'),/工程.*变化/)
  assert.equal(projects.length,2)
  assert.equal(created.length,0)
  assert.equal(app.library.defaultProject.id,extra.id)
})

test('Files discards a delayed project choice before creating a chat if the active file changed',async t=>{
  const {app,doc,projects,created}=await sharedProjectFile(t)
  const other=app.library.newDocument(), primary=projects[1]
  projects.push({...primary,id:randomUUID()})
  app.chooseProject=async()=>{
    await manage(app,other.path,'open')
    return primary.id
  }
  await assert.rejects(session(app,doc,'new'),/已变化/)
  assert.equal(app.fileSelection.doc.id,other.id)
  assert.equal(created.length,0)
})

test('only the explicit new action creates the first Codex session and archived chats stay in history',async t=>{
  const {app,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const doc=app.library.newDocument()
  assert.equal((await manage(app,doc.path,'open')).hasFileSessions,false)
  assert.deepEqual((await session(app,doc)).fileSessions,[])
  await assert.rejects(session(app,doc,'recent'))
  assert.deepEqual(calls,[])
  await app.command({action:'setDefaultSessionMode',mode:'ordinary'})
  const first=new URL((await session(app,doc,'new')).url).pathname.slice(1)
  assert.equal(app.state(app.current).session.kind,'readonly')
  assert.equal(first,doc.data.current)
  assert.equal((await app.command({action:'allFiles',docId:doc.id})).hasFileSessions,true)
  await assert.rejects(session(app,doc,'new'))
  app.bridge.sessionLabels=async()=>[{id:first,archived:true}]
  await assert.rejects(session(app,doc,'recent'),/已归档/)
  assert.equal(doc.data.current,first)
  assert.equal(calls.filter(c=>c==='create').length,1)
  const next=new URL((await session(app,doc,'new-ordinary',{hasFileSessions:true})).url).pathname.slice(1)
  assert.equal(app.state(app.current).session.kind,'ordinary')
  assert.notEqual(first,next)
  assert.equal(doc.data.current,next)
  assert(doc.data.sessions.some(s=>s.id===first))
  assert.equal(calls.filter(c=>c==='create').length,2)
})

test('a stale history selection cannot open a different task or start a new chat',async t=>{
  const {app,calls}=setup(t)
  const doc=app.library.newDocument(), id=randomUUID()
  doc.attach(id)
  await manage(app,doc.path,'open')
  const opened=app.current
  const before=[...calls]
  app.bridge.sessionLabels=async()=>{
    app.library.unbind(doc,id)
    return [{id,title:'失效会话',archived:false}]
  }
  await assert.rejects(session(app,doc,id),/已变化/)
  await assert.rejects(session(app,doc,id))
  assert.equal(app.current,opened)
  assert.deepEqual(calls,before)
})

test('the file window prefers verified active chats and never creates a replacement on a lookup or connection error',async t=>{
  const {app,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const doc=app.library.newDocument()
  const active=randomUUID(), other=randomUUID()
  doc.attach(active)
  doc.attach(other)
  await manage(app,doc.path,'open')
  app.bridge.sessionLabels=async()=>[{id:active,archived:false},{id:other}]
  assert.equal(new URL((await session(app,doc,'recent')).url).pathname,'/'+active)
  app.bridge.sessionLabels=async()=>{throw Error('离线')}
  app.bridge.verify=async()=>{throw Error('无法验证')}
  await assert.rejects(session(app,doc,other))
  assert.equal(doc.data.current,active)
  assert(!calls.includes('create'))
})

test('the catalog merges known files with unopened Markdown under default project roots only',async t=>{
  const {root,app,calls,events}=setup(t)
  const project=join(root,'01_forma'), nested=join(project,'docs','独立工程')
  const first=join(project,'docs','产品','写作'), second=join(project,'docs','设计','写作')
  const empty=join(root,'空项目'), outside=join(root,'01_forma_other')
  for (const dir of [first,second,nested,empty,outside]) mkdirSync(dir,{recursive:true})
  const known=join(first,'说明.md'), fresh=join(second,'说明.md')
  for (const file of [known,fresh,join(first,'2.MARKDOWN'),join(first,'10.MD'),join(project,'首页.md'),
    join(nested,'首页.md'),join(outside,'未选择.md')]) writeFileSync(file,file)
  app.library.open({path:known})
  const before=readFileSync(app.library.indexPath)
  app.bridge.projects=async ({allRoots=false}={})=>{
    assert.equal(allRoots,false)
    return [project,nested,empty,project].map((path,i)=>({id:String(i),name:'名称',path}))
  }
  await assert.rejects(manage(app,fresh,'open'))
  const rows=await list(app)
  assert.deepEqual(new Set(rows.map(r=>r.path)),new Set([project,nested,empty]))
  const main=rows.find(r=>r.path===project)
  assert.deepEqual(main.documents,['首页.md'])
  assert.equal(main.directories.length,1)
  const [docs]=main.directories
  assert.equal(docs.name,'docs')
  assert.deepEqual(docs.documents,[])
  const leaves=docs.directories.flatMap(r=>r.directories)
  assert.equal(leaves.length,2)
  assert.deepEqual(leaves.find(r=>r.path===first).documents,['2.MARKDOWN','10.MD','说明.md'])
  assert.deepEqual(leaves.find(r=>r.path===second).documents,['说明.md'])
  assert.deepEqual(rows.find(r=>r.path===nested).documents,['首页.md'])
  assert.deepEqual(rows.find(r=>r.path===empty).directories,[])
  assert.deepEqual(readFileSync(app.library.indexPath),before)
  assert(!main.manageable && !main.removable && !docs.manageable)
  await assert.rejects(manage(app,docs.path,'trash',true))
  await assert.rejects(manage(app,join(outside,'未选择.md'),'open'))
  const opened=await manage(app,fresh,'open')
  assert.equal(opened.hasFileSessions,false)
  assert.equal(app.library.opened.get(opened.docId).state().text,fresh)
  assert.equal(app.library.index.length,2)
  assert.equal(app.current,null)
  assert.deepEqual(calls,[])
  assert.deepEqual(events,[])
})

test('legacy folder and file grants migrate once without reviving hidden roots or expanding single files',async t=>{
  const {root,app,restart}=setup(t)
  const folders=['共享','已移除','仅单篇','已关闭'].map(name=>join(root,name))
  const [shared,hidden,single,closed]=folders
  for (const folder of folders) {
    mkdirSync(folder)
    writeFileSync(join(folder,'邻稿.md'),'邻稿')
  }
  const loose=join(single,'选择.md')
  writeFileSync(loose,'单篇')
  const row=(folder,extra)=>({id:randomUUID(),threadIds:[],workspace:{folder,activeId:null,members:[],...extra}})
  const file=row(single,{single:true})
  Object.assign(file,{path:loose,name:'选择.md'})
  Object.assign(file.workspace,{activeId:file.id,members:[file.id]})
  const legacy=[row(shared,{openOrder:2,taskRemovedAt:2}),row(shared,{openOrder:4}),
    row(hidden,{openOrder:3,taskRemovedAt:3}),row(closed,{closed:true}),file]
  writeFileSync(app.library.indexPath,JSON.stringify(legacy))
  const next=await restart()
  const catalog={folders:[{path:shared},{path:hidden,hidden:true}],documents:[file.id]}
  assert.deepEqual(JSON.parse(readFileSync(next.library.indexPath,'utf8')).catalog,catalog)
  const rows=await list(next)
  assert.deepEqual(rows.map(row=>row.path),[shared,single])
  assert.deepEqual(rows.find(row=>row.path===shared).documents,['邻稿.md'])
  assert.deepEqual(rows.find(row=>row.path===single).documents,['选择.md'])
  for (const folder of [single,closed,hidden]) await assert.rejects(manage(next,join(folder,'邻稿.md'),'open'))
  await manage(next,shared,'remove',true)
  const reopened=await restart()
  assert.deepEqual((await list(reopened)).map(row=>row.path),[single])
  const recent=taskFolders(reopened.library).find(row=>row.folder===shared)
  assert.equal(recent.taskRemovedAt,recent.order)
  assert.equal(reopened.library.index.length,legacy.length)
  assert.equal(readFileSync(loose,'utf8'),'单篇')
})

test('the catalog preserves an empty folder after its last workbench leaves, including across a restart',async t=>{
  const {root,app,restart}=setup(t)
  const first=join(root,'甲'),second=join(root,'乙')
  mkdirSync(first)
  mkdirSync(second)
  const path=join(second,'原稿.md')
  writeFileSync(path,'正文')
  const doc=app.library.open({path})
  app.library.select(doc,{folder:first,activeId:null,members:[]})
  app.library.select(doc,{folder:second,activeId:doc.id,members:[doc.id]})
  t.mock.method(app.library,'folderOwners',()=>assert.fail('rendering the file tree consulted a workbench owner'))
  const check=async target=>{
    const rows=await list(target)
    assert.deepEqual(rows.map(row=>row.path),[first,second])
    assert.deepEqual(rows[0].documents,[])
    assert(rows[0].manageable && rows[0].removable)
    assert.deepEqual(rows[1].documents,['原稿.md'])
  }
  await check(app)
  const next=await restart()
  await check(next)
  await manage(next,first,'rename',true,'丙')
  const renamed=join(root,'丙')
  mkdirSync(first)
  assert.deepEqual(new Set((await list(next)).map(row=>row.path)),new Set([renamed,second]))
  const read=fs.readdir
  let removed=false
  t.mock.method(fs,'readdir',async (...args)=>{
    const entries=await read(...args)
    if (args[0]===renamed && !removed) {
      removed=true
      await manage(next,renamed,'remove',true)
    }
    return entries
  })
  assert.deepEqual((await list(next)).map(row=>row.path),[second])
  const reopened=await restart()
  assert.deepEqual((await list(reopened)).map(row=>row.path),[second])
  assert(existsSync(renamed))
  assert.equal(reopened.library.index.find(item=>item.id===doc.id).workspace.folder,second)
})

test('empty directories follow authorized filesystem paths without granting access to siblings',async t=>{
  const {root,app}=setup(t)
  const project=join(root,'项目'),outside=join(root,'手册'),loose=join(root,'单篇')
  for (const folder of [project,outside,loose]) {
    mkdirSync(join(folder,'正文','留空'),{recursive:true})
    writeFileSync(join(folder,'选择.md'),'正文')
    writeFileSync(join(folder,'正文','邻稿.md'),'邻稿')
    for (const name of ['node_modules','assets','.git']) mkdirSync(join(folder,name,'留空'),{recursive:true})
    symlinkSync(root,join(folder,'链接'))
  }
  app.bridge.projects=async()=>[{path:project}]
  const doc=app.library.open({path:join(outside,'选择.md')})
  app.library.select(doc,{folder:outside,activeId:doc.id,members:[doc.id]})
  app.library.open({path:join(loose,'选择.md')})
  const rows=await list(app)
  for (const folder of [project,outside]) {
    const row=rows.find(item=>item.path===folder)
    assert.deepEqual(row.directories.map(item=>item.name),['正文'])
    const [body]=row.directories
    assert.deepEqual(body.documents,folder===project ? ['邻稿.md'] : [])
    assert.deepEqual(body.directories.map(item=>item.name),['留空'])
    const [empty]=body.directories
    assert(!empty.manageable && !empty.removable && !empty.bound)
    await assert.rejects(manage(app,empty.path,'trash',true))
  }
  assert.deepEqual(rows.find(item=>item.path===loose).directories,[])
  for (const folder of [loose,outside]) await assert.rejects(manage(app,join(folder,'正文','邻稿.md'),'open'))
  await manage(app,join(outside,'正文'),'ignore',true)
  assert.deepEqual((await list(app)).find(item=>item.path===outside).directories,[])
})

test('a removed nested empty folder does not reappear through its parent, but a project may still show it',async t=>{
  const {root,app}=setup(t)
  const folder=join(root,'手册'),child=join(folder,'留空')
  mkdirSync(child,{recursive:true})
  for (const dir of [folder,child]) {
    const filename=join(folder,dir===folder ? '提纲.md' : '笔记.md')
    writeFileSync(filename,'正文')
    const doc=app.library.open({path:filename})
    app.library.select(doc,{folder:dir,activeId:null,members:[]})
  }
  assert.equal((await list(app))[0].directories[0].path,child)
  await manage(app,child,'remove',true)
  assert.deepEqual((await list(app))[0].directories,[])
  app.bridge.projects=async()=>[{path:folder}]
  const [visible]=(await list(app))[0].directories
  assert.equal(visible.path,child)
  assert(!visible.bound && !visible.manageable && !visible.removable)
})

test('outside projects, known descendants follow the task path without granting access to neighbours',async t=>{
  const {root,app,calls,events}=setup(t)
  const task=join(root,'b244','手册'), project=join(root,'main','手册')
  const first=join(task,'正文','上篇','插图'), second=join(task,'正文','下篇','插图')
  const appendix=join(task,'附录'), outside=join(root,'b244','手册副本')
  for (const dir of [project,first,second,appendix,outside]) mkdirSync(dir,{recursive:true})
  const index=join(task,'目录.md'), a=join(first,'图注.md'), b=join(second,'图注.md')
  const other=join(appendix,'索引.md'), loose=join(outside,'目录.md'), neighbour=join(first,'未打开.md')
  for (const path of [index,a,b,other,loose,neighbour,join(project,'目录.md')]) writeFileSync(path,path)
  app.bridge.projects=async()=>[{path:project}]
  const owner=app.library.open({path:index}), member=app.library.open({path:a})
  app.library.select(owner,{folder:task,activeId:member.id,members:[owner.id,member.id]})
  for (const path of [b,other,loose,b]) app.library.open({path})
  const before=readFileSync(app.library.indexPath)
  const rows=await list(app)
  assert.deepEqual(rows.map(row=>row.path),[project,task,outside])
  const [,manual,copy]=rows
  assert.equal(manual.parent,'b244')
  assert(manual.bound && manual.removable && !manual.inProject)
  assert.deepEqual(manual.documents,['目录.md'])
  assert.deepEqual(copy.documents,['目录.md'])
  const body=manual.directories.find(row=>row.name==='正文')
  assert(!body.bound && !body.manageable && !body.removable)
  assert.deepEqual(manual.directories.find(row=>row.path===appendix).documents,['索引.md'])
  const leaves=body.directories.flatMap(row=>row.directories)
  assert.deepEqual(leaves.map(row=>[row.path,row.documents]),[[first,['图注.md']],[second,['图注.md']]])
  assert.deepEqual(await list(app),rows)
  assert.deepEqual(readFileSync(app.library.indexPath),before)
  assert.deepEqual(calls,[])
  assert.deepEqual(events,[])
  await assert.rejects(manage(app,body.path,'trash',true))
  await assert.rejects(manage(app,neighbour,'open'))
  assert.equal((await manage(app,b,'open')).docId,app.library.index.find(row=>row.path===b).id)
  await manage(app,body.path,'ignoreGlobal',true)
  assert.deepEqual((await list(app)).find(row=>row.path===task).directories.map(row=>row.path),[appendix])
  await manage(app,'正文','restoreGlobal',true)
  assert.deepEqual(await list(app),rows)
  await manage(app,task,'ignoreGlobal',true)
  assert.deepEqual((await list(app)).map(row=>row.path),[outside])
})

test('loose files share real ancestors without a project or task, even when offline',async t=>{
  const {root,app}=setup(t)
  app.bridge.projects=async()=>{ throw Error('offline') }
  const base=join(root,'资料'), a=join(base,'甲','记录'), b=join(base,'乙','记录')
  for (const folder of [a,b]) {
    mkdirSync(folder,{recursive:true})
    const path=join(folder,'笔记.md')
    writeFileSync(path,'正文')
    app.library.open({path})
  }
  const rows=await list(app)
  assert.deepEqual(rows.map(row=>row.path),[base])
  assert(!rows[0].bound && !rows[0].manageable && !rows[0].removable)
  assert.deepEqual(rows[0].directories.map(row=>row.directories[0].path),[a,b])
  await manage(app,join(base,'甲'),'ignore',true)
  assert.deepEqual((await list(app)).map(row=>row.path),[b])
  await manage(app,join(base,'甲'),'restore',true)
  assert.deepEqual(await list(app),rows)
  await manage(app,join(base,'甲'),'ignoreGlobal',true)
  renameSync(join(b,'笔记.md'),join(b,'改名.md'))
  assert.deepEqual(await list(app),[])
  await manage(app,'甲','restoreGlobal',true)
  assert.deepEqual((await list(app)).map(row=>row.path),[a])
})

test('a task outside projects keeps nested tasks in place and ignores nested projects before scanning',async t=>{
  const {root,app}=setup(t)
  const manual=join(root,'手册'), body=join(manual,'正文'), chapter=join(body,'章节')
  const project=join(body,'内嵌项目'), subtask=join(project,'子任务')
  for (const folder of [chapter,subtask,manual]) {
    mkdirSync(folder,{recursive:true})
    const path=join(folder,'目录.md')
    writeFileSync(path,folder)
    const doc=app.library.open({path})
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
  }
  const fresh=join(project,'项目稿.md')
  writeFileSync(fresh,'独立项目')
  app.bridge.projects=async()=>[{path:project}]
  const rows=await list(app)
  assert.deepEqual(rows.map(row=>row.path),[project,manual])
  const inner=rows[0].directories[0], outer=rows[1].directories[0].directories[0]
  assert.equal(inner.path,subtask)
  assert(inner.bound && inner.removable && inner.inProject)
  assert.equal(outer.path,chapter)
  assert(outer.bound && outer.removable && !outer.inProject)
  await manage(app,body,'ignoreGlobal',true)
  const scan=t.mock.method(fs,'readdir')
  const visible=await list(app)
  assert.deepEqual(visible.map(row=>row.path),[manual])
  assert.deepEqual(visible[0].directories,[])
  assert.deepEqual(scan.mock.calls.map(call=>call.arguments[0]),[manual])
  await assert.rejects(manage(app,fresh,'open'))
  await manage(app,'正文','restoreGlobal',true)
  assert.deepEqual(await list(app),rows)

  // A loose index exposes the real parent above the task, not its siblings.
  const index=join(root,'索引.md')
  writeFileSync(index,'目录')
  app.library.open({path:index})
  const mixed=await list(app)
  assert.deepEqual(mixed.map(row=>row.path),[project,root])
  assert.deepEqual(mixed[1].documents,['索引.md'])
  assert.equal(mixed[1].directories[0].path,manual)
  assert(mixed[1].directories[0].removable && !mixed[1].directories[0].inProject)
  await manage(app,root,'ignoreGlobal',true)
  scan.mock.resetCalls()
  assert.deepEqual(await list(app),[])
  assert.equal(scan.mock.callCount(),0)
  await manage(app,mixed[1].name,'restoreGlobal',true)
  assert.deepEqual(await list(app),mixed)
})

test('refresh discovers new files, drops stale paths, and keeps local browsing available offline',async t=>{
  const {root,app}=setup(t)
  const project=join(root,'项目'), file=join(project,'新增.md')
  mkdirSync(project)
  app.bridge.projects=async()=>[{path:project}]
  assert.deepEqual((await list(app))[0].documents,[])
  writeFileSync(file,'新内容')
  await assert.rejects(manage(app,file,'open'))
  app.bridge.projects=async()=>{throw Error('offline')}
  assert.deepEqual((await list(app))[0].documents,['新增.md'])
  renameSync(file,join(project,'改名.md'))
  await assert.rejects(manage(app,file,'open'))
  assert.deepEqual((await list(app))[0].documents,['改名.md'])
  app.bridge.projects=async()=>[]
  assert.deepEqual(await list(app),[])
  await assert.rejects(manage(app,join(project,'改名.md'),'open'))
  assert.equal(app.library.index.length,0)
})

test('catalog includes reference and dependency Markdown but cannot follow links or expose private records',async t=>{
  const {root,app}=setup(t)
  const project=join(root,'项目'), sub=join(project,'正文'), other=join(root,'外部')
  const included=['assets','旧.assets','node_modules','.github']
  for (const dir of [sub,other,...['.git',...included].map(name=>join(project,name))]) {
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'笔记.md'),'内容')
  }
  symlinkSync(other,join(project,'链接'))
  symlinkSync(join(other,'笔记.md'),join(project,'链接.md'))
  linkSync(join(other,'笔记.md'),join(project,'硬链接.md'))
  writeFileSync(join(project,'.隐藏.md'),'')
  writeFileSync(join(project,'图片.png'),'')
  app.bridge.projects=async()=>[project,app.library.home,'/'].map(path=>({path}))
  const rows=await list(app)
  assert.equal(rows.length,1)
  assert.deepEqual(new Set(rows[0].directories.map(r=>r.name)),new Set(['正文',...included]))
  assert.deepEqual(rows[0].documents,['.隐藏.md'])
  await assert.rejects(manage(app,join(project,'.git','笔记.md'),'open'))
  renameSync(sub,join(project,'旧正文'))
  symlinkSync(other,sub)
  await assert.rejects(manage(app,join(sub,'笔记.md'),'open'))
  assert.equal(app.library.index.length,0)
})

test('ignoring a catalog directory skips its subtree, including known files and nested projects, across restarts',async t=>{
  const {root,app,restart}=setup(t)
  const project=join(root,'工程'), hidden=join(project,'tests','node_modules')
  const nested=join(hidden,'包'), sibling=join(project,'tests','node_modules-other')
  const known=join(hidden,'已有.md')
  for (const dir of [nested,sibling]) {
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'说明.md'),'原文')
  }
  writeFileSync(known,'已打开')
  app.library.open({path:known})
  app.bridge.projects=async()=>[project,nested].map(path=>({path}))
  const index=readFileSync(app.library.indexPath)
  const scan=t.mock.method(fs,'readdir')
  const [main]=(await list(app)).filter(r=>r.path===project)
  assert(main.directories[0].directories.some(row=>row.path===hidden && !row.manageable))
  await assert.rejects(manage(app,join(root,'未展示'),'ignore',true))
  await assert.rejects(manage(app,hidden,'ignore'))
  await manage(app,hidden,'ignore',true)
  scan.mock.resetCalls()
  const {folders,ignoredPaths}=await app.command({action:'allFiles'})
  assert.deepEqual(ignoredPaths,[{path:hidden,folder:true}])
  assert.equal(folders.length,1)
  assert.deepEqual(folders[0].directories[0].directories.map(r=>r.path),[sibling])
  assert(!scan.mock.calls.some(c=>[hidden,nested].includes(c.arguments[0])))
  assert.deepEqual(readFileSync(app.library.indexPath),index)
  const reopened=await restart()
  assert.equal((await list(reopened)).length,1)
  await manage(reopened,hidden,'restore',true)
  assert.equal((await list(reopened)).length,2)
  assert.equal(readFileSync(known,'utf8'),'已打开')
})

test('a global folder rule skips current and future projects without replacing a path rule',async t=>{
  const {root,app,restart}=setup(t)
  const projects=['甲','乙','丙'].map(name=>join(root,name))
  const [a,b,c]=projects, first=join(a,'node_modules'), second=join(b,'tests','node_modules')
  const nested=join(second,'包'), third=join(c,'node_modules'), other=join(c,'node_modules-old')
  const sample=dir=>{
    mkdirSync(dir,{recursive:true})
    writeFileSync(join(dir,'说明.md'),'原文')
  }
  for (const dir of [first,second,nested,third,other]) sample(dir)
  projects.push(nested)
  app.library.open({path:join(nested,'说明.md')})
  app.bridge.projects=async()=>projects.map(path=>({path}))
  const paths=async target=>{
    const flatten=row=>[row.path,...(row.directories ?? []).flatMap(flatten)]
    return (await list(target)).flatMap(flatten).sort()
  }
  const config=join(app.library.home,'ignored-paths.json')
  assert.deepEqual(await paths(app),[...projects,first,join(b,'tests'),second,third,other].sort())
  assert(!existsSync(config))
  await manage(app,first,'ignore',true)
  assert(!(await paths(app)).includes(first))
  await assert.rejects(manage(app,first,'ignoreGlobal',true))
  await manage(app,second,'ignoreGlobal',true)
  await manage(app,third,'ignoreGlobal',true)
  const scan=t.mock.method(fs,'readdir')
  assert.deepEqual(await paths(app),[a,b,c,other].sort())
  assert(!scan.mock.calls.some(c=>[first,second,nested,third].includes(c.arguments[0])))
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),[
    {path:first,folder:true},{name:'node_modules',folder:true}
  ])
  const next=join(root,'新项目'), fourth=join(next,'node_modules')
  sample(fourth)
  projects.push(next)
  const reopened=await restart()
  assert.deepEqual(await paths(reopened),[a,b,c,other,next].sort())
  await manage(reopened,'node_modules','restoreGlobal',true)
  assert.deepEqual(await paths(reopened),[...projects,join(b,'tests'),second,third,other,fourth].sort())
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),[{path:first,folder:true}])
  await manage(reopened,first,'restore',true)
  assert((await paths(reopened)).includes(first))
  assert.equal(readFileSync(join(first,'说明.md'),'utf8'),'原文')
})

test('global names are literal, typed and apply to both project and individually opened documents',async t=>{
  const {root,app}=setup(t)
  const project=join(root,'工程'), filename='CHANGELOG.md', folder=join(project,'资料',filename)
  mkdirSync(folder,{recursive:true})
  for (const file of [join(folder,'保留.md'),join(project,filename),join(project,'CHANGELOG.md.md'),join(root,filename)])
    writeFileSync(file,'原文')
  app.library.open({path:join(root,filename)})
  app.bridge.projects=async()=>[{path:project}]
  const catalog=()=>app.command({action:'allFiles'})
  assert.equal((await catalog()).folders.length,2)
  await manage(app,join(project,filename),'ignoreGlobal')
  const files=await catalog()
  assert.equal(files.folders.length,1)
  assert.deepEqual(files.folders[0].documents,['CHANGELOG.md.md'])
  assert.equal(files.folders[0].directories[0].directories[0].path,folder)
  await manage(app,folder,'ignoreGlobal',true)
  assert.deepEqual((await catalog()).folders[0].directories,[])
  await manage(app,filename,'restoreGlobal')
  const restored=await catalog()
  assert.equal(restored.folders.length,2)
  assert(restored.folders.every(row=>row.documents.includes(filename)))
  assert.deepEqual(restored.ignoredPaths,[{name:filename,folder:true}])
  await assert.rejects(manage(app,'../'+filename,'restoreGlobal',true))
  await assert.rejects(manage(app,filename,'ignoreGlobal'))
  await manage(app,filename,'restoreGlobal',true)
  assert.deepEqual((await catalog()).ignoredPaths,[])
})

test('a file rule survives restoring its folder and does not change the active document, task or session',async t=>{
  const {app,events}=setup(t)
  const doc=app.library.newDocument(), dir=dirname(doc.path), other=join(dir,'不隐藏.md')
  const thread=randomUUID()
  doc.attach(thread)
  writeFileSync(other,'另一篇')
  await manage(app,doc.path,'open')
  const selected=app.fileSelection, index=readFileSync(app.library.indexPath)
  const current=()=>app.command({action:'allFiles',docId:doc.id})
  await current()
  await manage(app,doc.path,'ignore')
  assert.deepEqual((await current()).folders[0].documents,['不隐藏.md'])
  await manage(app,dir,'ignore',true)
  const hidden=await current()
  assert.deepEqual(hidden.folders,[])
  assert.equal(hidden.path,doc.path)
  assert.equal(hidden.hasFileSessions,true)
  await manage(app,dir,'restore',true)
  assert.deepEqual((await current()).folders[0].documents,['不隐藏.md'])
  await manage(app,doc.path,'restore')
  assert.equal((await current()).folders[0].documents.length,2)
  assert.deepEqual(JSON.parse(readFileSync(join(app.library.home,'ignored-paths.json'),'utf8')),[])
  assert.deepEqual(readFileSync(app.library.indexPath),index)
  assert.equal(doc.data.current,thread)
  assert.equal(app.fileSelection,selected)
  assert.deepEqual(events,[])
})

test('an ignore during an in-flight scan wins, and invalid preferences are never overwritten',async t=>{
  const {root,app}=setup(t)
  const file=join(root,'一篇.md'), config=join(app.library.home,'ignored-paths.json')
  writeFileSync(file,'正文')
  app.library.open({path:file})
  await list(app)
  let finish
  app.bridge.projects=()=>new Promise(resolve=>{finish=resolve})
  const scanning=list(app)
  await manage(app,file,'ignore')
  app.bridge.projects=async()=>[]
  finish([])
  assert.deepEqual(await scanning,[])
  writeFileSync(config,'{broken')
  assert.deepEqual(await list(app),[])
  await assert.rejects(manage(app,file,'restore'),/忽略列表/)
  assert.equal(readFileSync(config,'utf8'),'{broken')
  assert.equal(readFileSync(file,'utf8'),'正文')
})

test('a project scan overlapping a rename cannot publish an outdated directory',async t=>{
  const {root,app}=setup(t)
  const dir=join(root,'任务'), file=join(dir,'B.md')
  mkdirSync(dir)
  writeFileSync(join(dir,'A.md'),'当前篇')
  writeFileSync(file,'后台稿')
  app.bridge.projects=async()=>[{path:dir}]
  await list(app)
  const read=fs.readdir
  let renamed=false
  t.mock.method(fs,'readdir',async (...args)=>{
    const entries=await read(...args)
    if (args[0]===dir && !renamed) {
      renamed=true
      await manage(app,file,'rename',false,'C')
    }
    return entries
  })
  assert.deepEqual((await list(app))[0].documents,['A.md','C.md'])
  assert.equal(readFileSync(join(dir,'C.md'),'utf8'),'后台稿')
  assert.equal(app.library.index.length,0)
})

test('all files lists whole tasks and loose documents without opening files or connecting chats',async t=>{
  const {root,app,calls,events}=setup(t)
  assert.deepEqual(await list(app),[])
  const task=app.library.newDocument()
  const dir=dirname(task.path)
  for (const name of ['10 笔记.md','2 笔记.markdown','.隐藏.md','其他.txt']) writeFileSync(join(dir,name),'')
  mkdirSync(join(dir,'assets'))
  writeFileSync(join(dir,'assets','素材.md'),'')
  const loose=join(root,'单篇.md')
  writeFileSync(loose,'内容')
  writeFileSync(join(root,'未选择.md'),'')
  symlinkSync(loose,join(dir,'外部链接.md'))
  app.library.open({path:loose})
  for (let i=0;i<16;i++) app.library.newDocument()
  const before=readFileSync(app.library.indexPath)
  const rows=await list(app)
  assert.equal(rows.length,18)
  assert.deepEqual(rows.find(r=>r.path===dir).documents,['2 笔记.markdown','10 笔记.md',task.name])
  const last=rows.find(r=>r.path===root)
  assert(!last.bound && !last.manageable && !last.removable)
  assert.deepEqual(last.documents,['单篇.md'])
  assert.deepEqual(readFileSync(app.library.indexPath),before)
  assert.equal(app.current,null)
  assert.equal(app.views.size,0)
  assert.deepEqual(calls,['projects','projects'])
  assert.deepEqual(events,[])
  await assert.rejects(manage(app,join(root,'未选择.md'),'open'))
  await assert.rejects(manage(app,join(dir,'外部链接.md'),'open'))
  await assert.rejects(manage(app,root,'trash',true))
  await assert.rejects(manage(app,join(dir,'assets','素材.md'),'rename',false,'新建'))
  assert.deepEqual(events,[])
})

test('Files reviews an offline task after restart without opening an editor or admitting an unregistered sibling',async t=>{
  const {app,restart,calls}=setup(t)
  const owner=app.library.newDocument()
  const folder=dirname(owner.path)
  const w=app.view(owner).workspace
  w.bind(folder)
  const other=join(folder,'第二篇.md'),loose=join(folder,'未加入.md')
  writeFileSync(other,'正文')
  writeFileSync(loose,'其他')
  const doc=app.library.open({path:other})
  w.remember(doc,folder)
  doc.suggest(doc.synced,[{before:'正文',after:'新版'}])
  const next=await restart()
  const open=async path=>{
    const {url}=await manage(next,path,'open')
    return next.resolveView(url.split('/').at(-2))
  }
  const file=await open(owner.path),documentId=owner.id
  assert.equal(next.state(file).taskPendingCount,1)
  const {scope,documents:[item]}=await next.request(file,'taskreview',{documentId})
  assert.equal(item.id,doc.id)
  const selection=[{name:item.name,version:item.version,id:item.id,ids:item.items.map(s=>s.id)}]
  const result=await next.request(file,'taskdecide',{documentId,scope,selection,decision:'accept'})
  assert.equal(result.processed,1)
  assert.equal(readFileSync(other,'utf8'),'新版')
  const outside=await open(loose)
  assert.equal(next.state(outside).taskPendingCount,undefined)
  await assert.rejects(next.request(outside,'taskreview',{documentId:outside.doc.id}),{status:403})
  assert.equal(next.views.size,0)
  assert.equal(next.current,null)
  assert(!calls.includes('create'))
})

test('Files follows the current task but does not restore a chat on restart',async t=>{
  const {restart,calls,events}=setup(t)
  const app=await restart()
  const threadId=randomUUID()
  await openDraft(app,threadId)
  const original=app.current, first=original.doc
  const second=join(original.workspace.folder,'第二篇.md')
  writeFileSync(second,'# 正文')
  events.length=calls.length=0
  const {url}=await manage(app,second,'open')
  assert.notEqual(url,original.url)
  // The test closes and rebinds the same loopback port immediately.
  const headers={connection:'close'}
  const state=async()=>(await fetch(url+'state?visible=1',{headers})).json()
  assert.equal((await fetch(url,{headers})).status,200)
  const local=await state()
  assert.equal(local.local,true)
  assert.equal(local.text,'# 正文')
  assert.equal(local.folderBound,true)
  assert.equal(local.session.status,'connected')
  assert(local.session.bound)
  assert(!JSON.stringify(local).includes(threadId))
  const post=(route,body={})=>fetch(url+route,{method:'POST',headers:{...headers,origin:app.origin,
    'content-type':'application/json'},body:JSON.stringify({documentId:local.id,...body})})
  for (const op of ['reconnect','session','tasks','switchfolder','select','openincodex','unbind']) {
    assert.equal((await post(op,{action:'new'})).status,403)
  }
  assert.equal((await post('save',{text:'修改后',version:local.version})).status,200)
  assert.equal(readFileSync(second,'utf8'),'修改后')
  assert.equal(app.current,original)
  assert.equal(app.current.doc.id,local.id)
  assert.equal(first.workspace.activeId,local.id)
  assert.equal((await app.fromThread({action:'read',threadId})).text,'修改后')
  assert.equal(first.data.current,threadId)
  assert.deepEqual(calls,['check'])
  assert.deepEqual(events,[])
  const next=await restart()
  assert.equal((await state()).text,'修改后')
  assert.equal(next.current,null)
  assert.equal(next.views.size,0)
  assert.equal((await fetch(url+'?surface=files',{headers})).status,200)
  assert.equal((await state()).session.status,'idle')
  assert.equal(next.current,null)
  assert.equal(next.views.size,0)
  const {url:bound}=await manage(next,first.path,'open')
  assert.notEqual(bound,original.url)
  assert.equal((await (await fetch(bound+'state?visible=1')).json()).local,true)
  next.poll()
  assert.equal(next.current,null)
  assert.equal(next.library.sessionOwner(first.id).workspace.activeId,local.id)
  assert.equal((await state()).text,'修改后')
  assert.equal(next.current,null)
  assert.deepEqual(calls,['check'])
  assert.deepEqual(events,[])
})

test('reloading the Files editor after a new selection cannot retake the menu or reorder tasks',async t=>{
  const {restart,calls}=setup(t)
  const app=await restart()
  await openDraft(app)
  const first=app.current
  const {url}=await manage(app,first.doc.path,'open')
  const second=randomUUID()
  await openDraft(app,second)
  const next=await restart()
  await next.fromThread({action:'open',threadId:second})
  const order=next.openOrder, target=next.current.doc.id
  const response=await fetch(url+'?surface=files')
  assert.equal(response.status,200)
  await response.text()
  const page=await (await fetch(url+'state?visible=1')).json()
  assert.equal(page.id,first.doc.id)
  assert.equal(next.list().currentId,target)
  assert.equal(next.list().recent[0].id,target)
  assert.equal(next.openOrder,order)
  assert.equal((await next.command({action:'browser'})).docId,target)
  assert(!calls.includes('create'))
})

test('after restart a browsed sibling becomes the comment target only on an explicit launch',async t=>{
  const {restart,calls}=setup(t)
  const app=await restart()
  const threadId=randomUUID()
  const view=await openDraft(app,threadId)
  const sibling=join(view.workspace.folder,'另一篇.md')
  writeFileSync(sibling,'第二篇')
  await openDraft(app)
  const {url,docId}=await manage(app,sibling,'open')
  assert.notEqual(view.task.workspace.activeId,docId)
  const next=await restart()
  const page=next.resolveView(new URL(url).pathname.split('/')[2],true)
  assert.equal(next.state(page).text,'第二篇')
  assert.equal(next.state(page).session.commentToken,undefined)
  assert.equal(next.current,null)
  await session(next,page.doc,threadId)
  assert.equal(next.current.doc.id,docId)
  assert.equal(next.current.task.data.current,threadId)
  assert(next.state(page).session.commentToken)
  assert(!calls.includes('create'))
})

test('a passive Files reload leaves an archived chat in place and cannot cancel an in-flight open',async t=>{
  const {restart,calls}=setup(t)
  const app=await restart()
  const task=app.library.newDocument(), history=randomUUID(), current=randomUUID()
  task.attach(history)
  task.attach(current)
  const {url}=await manage(app,task.path,'open')
  const second=randomUUID()
  await openDraft(app,second)
  const next=await restart()
  const check=Promise.withResolvers()
  next.bridge.checkOrdinary=()=>check.promise
  next.bridge.isArchived=async id=>id===current
  const pending=next.fromThread({action:'open',threadId:second})
  const order=next.openOrder
  const response=await fetch(url+'?surface=files')
  await response.text()
  check.resolve(true)
  const result=await pending
  assert.equal(result.opening,true)
  assert.equal(next.openOrder,order)
  assert.equal(next.current.task.data.current,second)
  assert.equal(next.library.sessionOwner(task.id).data.current,current)
  const page=await (await fetch(url+'state?visible=1')).json()
  assert.equal(page.session.status,'idle')
  assert(!calls.includes('create'))
})

test('a live task shares busy state and its working copy across files without another resume',async t=>{
  const {app,calls,events}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const one=app.library.newDocument(), two=app.library.newDocument()
  const a=randomUUID(), b=randomUUID()
  one.attach(a)
  two.attach(b)
  const sibling=join(dirname(one.path),'另一个文件.md')
  writeFileSync(sibling,'正文')
  const open=async file=>{
    const {url}=await manage(app,file,'open')
    return app.resolveView(new URL(url).pathname.split('/')[2])
  }
  const first=await open(one.path)
  assert.equal(app.current,null)
  await session(app,one,a)
  const view=app.current
  view.session.busy=true
  const second=await open(sibling)
  assert.equal(app.current,view)
  assert.equal(view.task.data.current,a)
  assert.equal(view.doc,second.doc)
  assert.equal(app.state(second).session.busy,true)
  assert.equal(app.state(first).session.busy,true)
  assert.equal(view.doc,second.doc)
  assert.match(readFileSync(join(one.cwd,'current.md'),'utf8'),/正文/)
  assert.deepEqual(calls,['verify'])
  const third=await open(two.path)
  assert.equal(app.current,view)
  assert.equal(view.doc,second.doc)
  assert.equal(app.state(third).session.status,'idle')
  assert.equal(app.state(third).session.busy,false)
  assert.equal(app.state(first).session.busy,true)
  await open(one.path)
  assert.equal(app.current,view)
  assert.equal(view.doc,one)
  assert.equal(view.task.data.current,a)
  assert.deepEqual(calls,['verify'])
  assert.deepEqual(events,[])
})

test('the file window distinguishes unbound and linked tasks without attempting a connection',async t=>{
  const {app,calls,events}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const task=app.library.newDocument()
  const {url}=await manage(app,task.path,'open')
  const local=app.resolveView(new URL(url).pathname.split('/')[2])
  const state=()=>app.state(local).session
  assert.equal(state().bound,false)
  assert.deepEqual(calls,[])
  const id=randomUUID()
  task.attach(id)
  app.bridge.isArchived=async()=>{calls.push('lookup');return true}
  await manage(app,task.path,'open')
  assert.equal(state().bound,true)
  assert.equal(state().status,'idle')
  assert.equal(state().commentToken,undefined)
  assert.equal(task.data.current,id)
  assert.equal(app.current,null)
  assert.deepEqual(calls,[])
  assert.deepEqual(events,[])
})

for (const active of [true,false]) {
  test('Files keeps '+(active ? 'A' : 'no current chat')+' while browsing linked and unbound files until B is chosen',async t=>{
    const {app,calls,events}=setup(t)
    app.origin='http://127.0.0.1:12345'
    const b=randomUUID(), linked=app.library.newDocument(), free=app.library.newDocument()
    linked.attach(b)
    const sibling=join(dirname(linked.path),'乙稿.md')
    writeFileSync(sibling,'会话 B 的文档')
    writeFileSync(free.path,'独立文档')
    // When A is open, B already has a connected background view.
    const a=randomUUID()
    if (active) {
      await session(app,linked,b)
      await openDraft(app,a)
    }
    const original=app.current, prior=linked.workspace?.activeId
    const unchanged=()=>{
      assert.equal(app.current,original)
      assert.equal(app.current?.task.data.current,active ? a : undefined)
      assert.equal(linked.workspace?.activeId,prior)
      assert.deepEqual(calls,[])
      assert.deepEqual(events,[])
    }
    const open=async path=>{
      const {url}=await manage(app,path,'open')
      const local=app.resolveView(new URL(url).pathname.split('/')[2])
      const state=app.state(local)
      assert.equal(state.session.commentToken,undefined)
      assert.equal(state.session.busy,false)
      unchanged()
      return state
    }
    calls.length=events.length=0
    const target=await open(sibling)
    assert.equal(target.text,'会话 B 的文档')
    assert.equal(target.session.status,'idle')
    assert.equal((await open(free.path)).text,'独立文档')
    // Even the exact document still open in B cannot send to it from A.
    assert.equal((await open(linked.path)).session.status,'idle')
    const selected={path:sibling,id:target.id}
    await open(sibling)
    assert.equal((await session(app,selected)).fileSessions[0].id,b)
    unchanged()
    const result=await session(app,selected,b)
    assert.equal(new URL(result.url).pathname,'/'+b)
    assert.equal(app.current.task.data.current,b)
    assert.equal(app.current.doc.id,target.id)
    assert(!calls.includes('create'))
  })
}

test('a native menu pick authorizes only the chosen Markdown file and leaves the conversation untouched',async t=>{
  const {app,root,calls,events}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const first=join(root,'第一篇.md'), second=join(root,'第二篇.md'), alias=join(root,'链接.md')
  writeFileSync(first,'第一次打开')
  writeFileSync(second,'旁边的文件')
  symlinkSync(first,alias)
  await assert.rejects(manage(app,first,'open'))
  await assert.rejects(manage(app,alias,'openPicked'))
  const {url,hasFileSessions}=await manage(app,first,'openPicked')
  assert.equal(hasFileSessions,false)
  const file=app.resolveView(new URL(url).pathname.split('/')[2])
  assert.equal(app.state(file).text,'第一次打开')
  assert.equal(app.state(file).folderBound,false)
  await assert.rejects(manage(app,second,'open'))
  assert.equal(app.current,null)
  file.doc.attach(randomUUID())
  const again=await manage(app,first,'openPicked')
  assert.equal(again.url,url)
  assert.equal(again.hasFileSessions,true)
  assert.equal(app.current,null)
  assert.deepEqual(calls,[])
  assert.deepEqual(events,[])
})

test('a slow Files launch cannot override a newer selection or connect its old chat',async t=>{
  const {app,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const first=app.library.newDocument(), second=app.library.newDocument()
  const a=randomUUID(),b=randomUUID()
  first.attach(a)
  second.attach(b)
  const lookup=Promise.withResolvers()
  app.bridge.sessionLabels=()=>lookup.promise
  await manage(app,first.path,'open')
  const slow=session(app,first,a)
  await manage(app,second.path,'open')
  lookup.resolve([{id:a,archived:false}])
  await assert.rejects(slow,/已变化/)
  assert.equal(app.current,null)
  assert.equal(app.fileSelection.doc,second)
  assert.equal(app.views.size,0)
  assert.deepEqual(calls,[])
})

test('selecting a sibling never looks up a different chat or rolls back a later sidebar selection',async t=>{
  const {restart,calls}=setup(t)
  const app=await restart()
  const task=app.library.newDocument(), history=randomUUID(), current=randomUUID()
  task.attach(history)
  task.attach(current)
  await app.fromThread({action:'open',threadId:current})
  const view=app.current, url=view.url
  const older=join(view.workspace.folder,'提纲.md')
  writeFileSync(older,'旧选择')
  writeFileSync(join(view.workspace.folder,'正文.md'),'最后选择')
  const lookups=[]
  app.bridge.isArchived=async id=>{lookups.push(id);return false}
  const file=await manage(app,older,'open')
  const local=app.resolveView(new URL(file.url).pathname.split('/')[2])
  assert.equal(app.state(local).session.status,'connected')
  const selected=await app.pageRequest(view,view.key,'select',{documentId:view.doc.id,name:'正文.md'})
  assert.equal(selected.text,'最后选择')
  assert.equal(view.doc.name,'正文.md')
  assert.equal(task.data.current,current)
  assert.equal(app.state(local).text,'旧选择')
  assert.match(readFileSync(join(task.cwd,'current.md'),'utf8'),/scripts\/forma read/)
  assert.equal(managedReferences(app.library.home,{action:'read',threadId:current}).text,'最后选择')
  assert.equal(managedReferences(app.library.home,{action:'read',threadId:history}).text,'')
  assert.deepEqual(lookups,[])
  const next=await restart()
  const restored=await (await fetch(url+'state?visible=1')).json()
  assert.equal(restored.id,selected.id)
  assert.equal(restored.text,'最后选择')
  assert.equal(next.current.task.data.current,current)
  assert(!calls.includes('create'))
  assert.deepEqual(lookups,[current])
})

test('the native editor follows its document through renames and moves until it is trashed',async t=>{
  const {app,calls,events}=setup(t)
  const doc=app.library.newDocument()
  const dest=dirname(app.library.newDocument().path)
  const {docId,url}=await manage(app,doc.path,'open')
  assert.equal(docId,doc.id)
  const refresh=()=>app.command({action:'allFiles',docId})
  const original=doc.path
  await manage(app,original,'rename',false,'记录')
  writeFileSync(original,'同名的新文档')
  assert.equal((await refresh()).path,join(dirname(original),'记录.md'))
  await manage(app,dirname(original),'rename',true,'资料')
  assert.equal((await refresh()).path,join(dirname(dirname(original)),'资料','记录.md'))
  await manage(app,doc.path,'move')
  await app.command({action:'resolveMove',decision:{choice:'move',token:events.at(-1).move.token},path:dest})
  const current=await refresh()
  assert.equal(current.docId,docId)
  assert.equal(current.path,join(dest,'记录.md'))
  assert.equal((await manage(app,current.path,'open')).url,url)
  await manage(app,current.path,'trash')
  await app.command({action:'resolveTrash',decision:{choice:'trash',token:events.at(-1).trash.token}})
  assert.equal((await refresh()).path,undefined)
  assert.deepEqual(calls,Array(4).fill('projects'))
})

test('native file actions revalidate paths, preserve associations, and require native move and trash decisions',async t=>{
  const {app,calls,events}=setup(t)
  const first=app.library.newDocument()
  const other=app.library.newDocument()
  const old=dirname(first.path), dest=dirname(other.path)
  const thread=randomUUID()
  first.attach(thread)
  writeFileSync(join(old,'第二篇.md'),'原文')
  const file=join(old,'第二篇.md')
  await assert.rejects(manage(app,file,'rename',false,first.name))
  await manage(app,file,'rename',false,'正文')
  const renamed=join(old,'正文.md')
  assert.equal(readFileSync(renamed,'utf8'),'原文')
  await manage(app,renamed,'move')
  const move=events.at(-1).move
  assert.equal(move.path,renamed)
  assert(existsSync(renamed))
  await app.command({action:'resolveMove',decision:{choice:'move',token:move.token},path:dest})
  const moved=join(dest,'正文.md')
  assert(existsSync(moved))
  await manage(app,old,'rename',true,'写作')
  assert.equal(first.workspace.folder,join(dirname(old),'写作'))
  assert.equal(first.data.current,thread)
  await manage(app,moved,'trash')
  const deleted=events.at(-1).trash
  assert.equal(deleted.path,moved)
  assert(existsSync(moved))
  await app.command({action:'resolveTrash',decision:{choice:'cancel',token:deleted.token}})
  assert(existsSync(moved))
  await manage(app,moved,'trash')
  await app.command({action:'resolveTrash',decision:{choice:'trash',token:events.at(-1).trash.token}})
  assert(!existsSync(moved))
  await manage(app,first.workspace.folder,'remove',true)
  assert(!(await list(app)).some(r=>r.path===first.workspace.folder))
  await assert.rejects(manage(app,first.path,'open'))
  assert(existsSync(first.path))
  assert.equal(app.library.managedBinding(thread),first.id)
  assert.deepEqual(calls,['projects'])
})

test('Finder drafts appear without a chat and a changed target cannot complete a pending move',async t=>{
  const {app,events,calls}=setup(t)
  const dir=join(app.library.draftsPath,'离线任务')
  mkdirSync(dir)
  const file=join(dir,'创作.md')
  writeFileSync(file,'草稿')
  const [row]=await list(app)
  assert.deepEqual(row.documents,['创作.md'])
  assert.equal(app.library.index.length,0)
  const target=app.library.newDocument()
  await manage(app,file,'move')
  const {token}=events.at(-1).move
  renameSync(file,join(dir,'备份.md'))
  writeFileSync(file,'新文件')
  await assert.rejects(app.command({action:'resolveMove',decision:{token,choice:'move'},path:dirname(target.path)}))
  assert.equal(readFileSync(file,'utf8'),'新文件')
  assert.equal(app.current,null)
  assert.deepEqual(calls,['projects'])
})

const directoryAction=(app,row,operation,options={})=>app.command({action:'manageFile',file:{
  path:row.path,docId:row.folderKey,folder:true,operation,...options
}})

test('directory selection stays passive, creates at the selected level and opens only exact chats',async t=>{
  const {app,root,calls}=setup(t)
  app.origin='http://127.0.0.1:12345'
  const path=join(root,'项目')
  mkdirSync(path)
  app.bridge.projects=async()=>[{path,id:'project',name:'项目'}]
  const [project]=await list(app)
  await directoryAction(app,project,'createFolder',{name:'资料'})
  const [child]=(await list(app))[0].directories
  assert.equal((await directoryAction(app,child,'preview')).hasFileSessions,false)
  assert.equal(calls.includes('create'),false)
  const launch=(row,choice,hasFileSessions=false)=>directoryAction(app,row,'launch',{choice,hasFileSessions})
  await launch(project,'new-ordinary')
  const parent=app.current
  assert.equal((await directoryAction(app,child,'sessions')).fileSessions.length,0)
  assert.equal(app.current,parent)
  await launch(child,'new')
  const first=app.current.task.data.current
  assert.equal(app.current.doc.empty,true)
  assert.equal(app.current.workspace.folder,child.path)
  assert.deepEqual(app.current.workspace.names(child.path),[])
  await directoryAction(app,child,'createDocument',{name:'草稿.md'})
  assert.equal(readFileSync(join(child.path,'草稿.md'),'utf8'),'')
  assert.equal(app.current.task.data.current,first)
  app.current.workspace.select('草稿.md')
  await launch(child,'new-ordinary',true)
  const second=app.current.task.data.current
  assert.notEqual(first,second)
  assert.equal((await directoryAction(app,child,'preview')).fileTarget.id,second)
  await launch(child,first,true)
  assert.equal(app.current.task.data.current,first)
  assert.equal(app.current.doc.empty,true)
  assert.equal((await directoryAction(app,child,'preview')).fileTarget.id,first)
  assert.equal((await directoryAction(app,project,'sessions')).fileSessions.length,1)
  assert.equal(app.state(app.current).directoryView,true)
  const data=await app.request(app.current,'documents',{contents:true,directoryKey:'root'})
  assert.deepEqual(data.documents.map(d=>d.name),['草稿.md'])
})

test('directory creation rejects stale grants, duplicate and unsafe names and ignored entries',async t=>{
  const {root,app}=setup(t)
  const path=join(root,'目录')
  mkdirSync(path)
  app.bridge.projects=async()=>[{path}]
  const [row]=await list(app)
  const create=name=>directoryAction(app,row,'createDocument',{name})
  await create('保留.md')
  writeFileSync(join(path,'保留.md'),'原稿')
  await assert.rejects(create('保留.md'))
  assert.equal(readFileSync(join(path,'保留.md'),'utf8'),'原稿')
  await assert.rejects(create('../越界.md'))
  await assert.rejects(directoryAction(app,row,'createFolder',{name:'..'}))
  await list(app)
  await manage(app,join(path,'保留.md'),'ignoreGlobal')
  await assert.rejects(create('保留.md'),/忽略/)
  renameSync(path,path+'旧')
  mkdirSync(path)
  await assert.rejects(create('失效.md'))
  assert.equal(existsSync(join(path,'失效.md')),false)
})

test('directory launch restores the listing after restart and skips archived chats without reviving them',async t=>{
  const {app,root,restart}=setup(t)
  const path=join(root,'写作')
  mkdirSync(join(path,'空目录'),{recursive:true})
  writeFileSync(join(path,'正文.md'),'版本一')
  writeFileSync(join(path,'隐藏.md'),'隐藏')
  app.origin='http://127.0.0.1:12345'
  app.bridge.projects=async()=>[{path,id:'p',name:'写作'}]
  const [row]=await list(app)
  await manage(app,join(path,'隐藏.md'),'ignore')
  await list(app)
  await directoryAction(app,row,'launch',{choice:'new-ordinary'})
  const first=app.current.task.data.current
  await directoryAction(app,row,'launch',{choice:'new-ordinary',hasFileSessions:true})
  const second=app.current.task.data.current
  const next=await restart()
  const [again]=await list(next)
  assert.equal(row.folderKey,again.folderKey)
  next.bridge.sessionLabels=async entries=>entries.map(({id})=>({id,archived:id===second}))
  assert.equal((await directoryAction(next,again,'preview')).fileTarget.id,first)
  const archived=await directoryAction(next,again,'launch',{choice:second})
  assert.equal(archived.url,'codex://threads/'+second)
  const result=await directoryAction(next,again,'launch',{choice:'recent'})
  assert.equal(next.current.task.data.current,first)
  const view=next.resolveView(new URL(result.browserUrl).pathname.split('/')[2])
  const items=await next.request(view,'documents',{contents:true,directoryKey:'root'})
  assert.deepEqual(items.documents.map(d=>d.name),['正文.md'])
  assert.deepEqual(items.directories.map(d=>d.name),['空目录'])
  assert.equal(next.state(view).directoryView,true)
})

test('a loose file does not authorize its displayed parent for directory actions',async t=>{
  const {app,root,calls}=setup(t)
  const path=join(root,'散稿.md')
  writeFileSync(path,'独立')
  await manage(app,path,'openPicked')
  const [row]=await list(app)
  assert.equal(row.folderKey,undefined)
  for (const op of ['launch','createFolder','createDocument'])
    await assert.rejects(directoryAction(app,row,op,{choice:'new',name:'相邻.md'}))
  assert.equal(calls.includes('create'),false)
  assert.equal(existsSync(join(root,'相邻.md')),false)
})
