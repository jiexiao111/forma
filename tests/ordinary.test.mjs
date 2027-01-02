import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { codexLink } from '../service/addresses.mjs'
import { openDraft } from './folder-actions.mjs'

function setup(t) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-ordinary-')))
  const a=randomUUID(), b=randomUUID()
  const project={id:randomUUID(),name:'写作',path:home}
  const events=[], created=[], verified=[], polled=[]
  const allowed=new Set([a,b])
  const bridge={
    activeThreadIds:async ids=>new Set(ids),
    checkOrdinary:async id=>{ if (!allowed.has(id)) throw Error('无效会话'); return true },
    ordinaryProject:async id=>{ assert(allowed.has(id)); return project },
    projects:async()=>[project],
    create:async data=>{ created.push(data); return randomUUID() },
    verify:async data=>{ verified.push(data.threadId); return true },
    read:async id=>{ polled.push(id); return {busy:false,turns:[]} },
    close:async()=>{}
  }
  function start() {
    const app=new Workbench({home,bridge,notify:event=>events.push(event)})
    app.origin='http://127.0.0.1:12345'
    return app
  }
  let app=start()
  const restart=async()=>{await app.close(); app=start(); return app}
  t.after(async()=>{await app.close();rmSync(home,{recursive:true,force:true})})
  return {app,a,b,allowed,project,events,created,verified,polled,restart}
}

const open=(app,threadId)=>app.fromThread({threadId,action:'open'})
const read=(app,threadId)=>app.fromThread({threadId,action:'read'})
const suggest=(app,threadId,version,...edits)=>app.fromThread({threadId,action:'suggest',version,edits})
const save=(app,text)=>app.request(app.current,'save',{documentId:app.current.doc.id,version:app.state(app.current).version,text})
const disk=app=>readFileSync(app.current.doc.path,'utf8')
const restore=(app,v,threadId,currentId=v.task.data.current)=>app.request(v,'session',{
  action:'restore',documentId:v.doc.id,currentId,threadId
})
const unbindCurrent=(app,v)=>app.request(v,'unbind',{
  documentId:v.doc.id,currentId:v.task.data.current,threadId:v.task.data.current
})

test('concurrent first opens share an empty sidebar until the first manual creation',async t=>{
  const {app,a,project,events,created,verified,polled,restart}=setup(t)
  await app.command({action:'setDefaultProject',projectId:project.id})
  const [first,again]=await Promise.all([open(app,a),open(app,a)])
  assert.equal(first.document,again.document)
  assert.equal(app.state(app.current).empty,true)
  assert.equal(app.views.size,1)
  assert.deepEqual(app.list().drafts,[])
  const emptyId=app.current.doc.id
  const launch=events.find(e=>e.event==='openWorkbench')
  const deep=new URL(launch.url)
  assert.equal(deep.hostname,'threads')
  assert.equal(deep.pathname,'/'+a)
  assert.equal(deep.searchParams.get('browserUrl'),app.current.url)
  assert(!JSON.stringify(first).includes(app.current.url))
  assert.equal((await app.fromThread({threadId:a,action:'status'})).visible,false)
  app.visible(app.current)
  assert.equal((await app.fromThread({threadId:a,action:'status'})).visible,true)
  const {id}=await app.request(app.current,'create',{documentId:emptyId,name:'手写稿'})
  assert.equal(app.list().drafts.length,1)
  assert.equal(disk(app),'')
  await assert.rejects(app.request(app.current,'create',{documentId:emptyId,name:'重复提交'}),{status:409})
  assert.equal(app.list().drafts.length,1)
  await save(app,'手写稿')
  const next=await restart()
  await open(next,a)
  assert.equal(next.current.doc.id,id)
  assert.equal((await read(next,a)).text,'手写稿')
  assert.equal(next.state(next.current).session.kind,'ordinary')
  next.poll()
  assert.deepEqual([created,verified,polled],[[],[],[]])
  await next.command({action:'new'})
  assert.equal(created[0].project.id,project.id)
  assert.notEqual(next.current.doc.id,id)
  assert.notEqual(next.state(next.current).session.kind,'ordinary')
})

test('archiving current or history closes only its own connection and blocks read-only references',async t=>{
  const {app,a,b,created}=setup(t)
  await openDraft(app,a)
  const view=app.current
  await save(app,'保留原稿')
  await app.request(view,'session',{action:'new'})
  const current=view.task.data.current, calls=[]
  const change=(id,archived,extra={})=>app.request(view,'sessionarchive',{
    documentId:view.doc.id,threadId:id,currentId:current,archived,...extra
  })
  app.bridge.setArchived=async (id,archived,binding)=>{
    assert.equal(binding,view.task.data.sessions.find(s=>s.id===id))
    calls.push([id,archived])
  }
  await assert.rejects(change(b,true),{status:403})
  await assert.rejects(change(a,true,{currentId:a}),{status:409})
  await assert.rejects(change(a,true,{documentId:'stale'}),{status:409})
  await assert.rejects(change(a,'false'),{status:409})
  view.session.busy=true
  await assert.rejects(change(current,true),{status:409})
  assert.deepEqual(await change(a,true),{archived:true})
  view.session.busy=false
  assert.deepEqual(await change(a,false),{archived:false})
  const archive=app.bridge.setArchived
  app.bridge.setArchived=async()=>{throw Error('操作失败')}
  await assert.rejects(change(current,true),{status:503})
  assert.equal(view.connecting,false)
  assert.equal(view.task.data.current,current)
  app.bridge.setArchived=archive
  const result=await change(current,true)
  assert.equal(result.archived,true)
  assert.equal(result.session.currentId,current)
  assert.equal(result.session.status,'archived')
  assert.equal(result.openUrl,undefined)
  assert.deepEqual(calls,[[a,true],[a,false],[current,true]])
  assert.deepEqual(view.task.data.sessions.map(s=>s.id),[current,a])
  assert(!view.watching.has(current))
  assert.equal(disk(app),'保留原稿')
  assert.equal(created.length,1)
  for (const action of ['open','read','documents','materials','status']) {
    await assert.rejects(app.fromThread({action,threadId:current}),/已归档/)
  }
  await restore(app,view,a)
  assert.equal(view.task.data.current,a)
  await assert.rejects(restore(app,view,current),/已归档/)
  await change(current,false,{currentId:a})
  assert.equal(view.task.data.current,a)
  await restore(app,view,current)
  assert.equal(view.session.status,'connected')
})

test('archiving the last ordinary chat survives restart, blocks Skill reads and permits explicit unarchive',async t=>{
  const {app,a,created,restart,events}=setup(t)
  app.addresses.pin(12345)
  await openDraft(app,a)
  await save(app,'继续编辑')
  const v=app.current, documentId=v.doc.id, key=v.key
  const archive=()=>app.request(v,'sessionarchive',{documentId,currentId:a,threadId:a,archived:true})
  const {promise,resolve}=Promise.withResolvers()
  app.bridge.setArchived=async()=>promise
  const first=archive()
  await assert.rejects(archive(),{status:409})
  resolve()
  const result=await first
  await assert.rejects(archive(),{status:409})
  assert.equal(result.session.status,'archived')
  assert.equal(result.session.currentId,a)
  assert.equal(result.openUrl,undefined)
  assert.equal(v.key,key)
  const count=events.length
  const next=await restart()
  const page=next.resolveView(key)
  assert.equal(page.session.status,'archived')
  assert.equal(page.doc.id,documentId)
  assert.equal(next.state(page).text,'继续编辑')
  for (const action of ['open','status','documents','read','suggest','batch','materials']) {
    await assert.rejects(next.fromThread({action,threadId:a}),/已归档/)
  }
  await assert.rejects(next.pageRequest(page,key,'reconnect',{documentId}),/已归档/)
  await assert.rejects(next.pageRequest(page,key,'create',{documentId,name:'无权新建'}),/已归档/)
  assert.equal(events.length,count)
  assert.equal(created.length,0)
  await next.pageRequest(page,key,'sessionarchive',{documentId,currentId:a,threadId:a,archived:false})
  await open(next,a)
  assert.equal(next.current.key,key)
  assert.equal((await read(next,a)).text,'继续编辑')
  assert.equal(created.length,0)
})

test('archiving on an empty sidebar never opens a project picker or creates a draft',async t=>{
  const {app,a,created}=setup(t)
  await open(app,a)
  const v=app.current, documentId=v.doc.id
  let prompts=0
  app.bridge.setArchived=async()=>{}
  app.chooseProject=()=>{ prompts++ }
  const result=await app.pageRequest(v,v.key,'sessionarchive',{documentId,currentId:a,threadId:a,archived:true})
  assert.equal(result.archived,true)
  assert.equal(result.session.status,'archived')
  assert.equal(prompts,0)
  assert.equal(created.length,0)
  assert.deepEqual(app.list().drafts,[])
  await assert.rejects(open(app,a),/已归档/)
})

test('an explicit new conversation is still available after the last chat is archived',async t=>{
  const {app,a,created}=setup(t)
  await openDraft(app,a)
  const v=app.current
  await app.command({action:'setDefaultSessionMode',mode:'ordinary'})
  app.bridge.setArchived=async()=>{}
  await app.request(v,'sessionarchive',{documentId:v.doc.id,currentId:a,threadId:a,archived:true})
  assert.equal(created.length,0)
  const result=await app.pageRequest(v,v.key,'session',{action:'new',kind:'readonly',currentId:a,documentId:v.doc.id})
  assert.equal(created.length,1)
  assert.equal(v.session.kind,'readonly')
  assert.equal(result.session.currentId,a)
  assert.equal(result.session.status,'archived')
  assert.equal(new URL(result.openUrl).pathname,'/'+v.task.data.current)
  assert.equal(app.library.defaultSessionMode,'ordinary')
})

test('an archive made in Codex closes the existing ordinary page without a fallback',async t=>{
  const {app,a,created,restart}=setup(t)
  await openDraft(app,a)
  const v=app.current
  app.bridge.isArchived=async id=>id===a
  await assert.rejects(open(app,a),/已归档/)
  assert.equal(v.session.status,'archived')
  assert.equal(v.task.data.current,a)
  const next=await restart()
  next.bridge.isArchived=async()=>undefined
  await assert.rejects(open(next,a),/已归档/)
  next.bridge.isArchived=async()=>false
  await open(next,a)
  assert.equal(next.current.task.data.current,a)
  assert.equal(next.current.session.status,'connected')
  assert.equal(next.current.doc.id,v.doc.id)
  assert.equal(created.length,0)
})

test('archive labels reconcile external changes but a late result never overrides a newer local archive',async t=>{
  const {app,a,created}=setup(t)
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  const lookup=()=>app.request(v,'sessionlabels',{documentId})
  const pending=Promise.withResolvers()
  app.bridge.sessionLabels=async()=>pending.promise
  app.bridge.setArchived=async()=>{}
  const stale=lookup()
  await app.request(v,'sessionarchive',{documentId,threadId:a,currentId:a,archived:true})
  pending.resolve([{id:a,archived:false}])
  assert.equal((await stale).labels[0].archived,true)
  assert.equal(v.session.status,'archived')
  app.bridge.sessionLabels=async()=>[{id:a,archived:false}]
  await lookup()
  await open(app,a)
  assert.equal(v.session.status,'connected')
  app.bridge.sessionLabels=async()=>[{id:a,archived:true}]
  await lookup()
  assert.equal(v.session.status,'archived')
  await assert.rejects(open(app,a),/已归档/)
  assert.equal(created.length,0)
})

test('session labels are scoped to live bindings even if a lookup finishes after unbinding',async t=>{
  const {app,a,b,created,verified,polled}=setup(t)
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  const {promise,resolve}=Promise.withResolvers()
  app.bridge.sessionLabels=async sessions=>{
    assert.deepEqual(sessions.map(s=>s.id),[a])
    return promise
  }
  const lookup=()=>app.request(v,'sessionlabels',{documentId,threadId:b})
  const first=lookup()
  resolve([{id:a,title:'会话',project:'写作',archived:true,cwd:'/private',preview:'内容'},{id:b,title:'其他会话'}])
  assert.deepEqual(await first,{labels:[{id:a,title:'会话',project:'写作',archived:true}]})
  const second=lookup()
  await app.request(v,'unbind',{threadId:a,currentId:a,documentId})
  assert.deepEqual(await second,{labels:[]})
  assert.deepEqual([created,verified,polled],[[],[],[]])
})

test('invalid chats, unbound actions and missing drafts never create substitute documents',async t=>{
  const {app,a,events,created}=setup(t)
  await assert.rejects(open(app,randomUUID()))
  for (const action of ['read','status','suggest','save','decide']) {
    await assert.rejects(app.fromThread({threadId:a,action}))
  }
  assert.equal(app.list().drafts.length,0)
  assert.equal(events.length,0)
  await openDraft(app,a)
  unlinkSync(app.current.doc.path)
  await assert.rejects(open(app,a))
  assert.equal(app.list().drafts.length,0)
  assert.equal(created.length,0)
})

test('same text in two chats cannot transfer revisions, history or pending proposals',async t=>{
  const {app,a,b}=setup(t)
  await openDraft(app,a)
  await save(app,'相同正文')
  const first=app.current
  const {version}=await read(app,a)
  await openDraft(app,b)
  await save(app,'相同正文')
  const second=app.current
  assert.notEqual(first.doc.id,second.doc.id)
  const edit={before:'相同正文',after:'第一篇的建议'}
  await assert.rejects(suggest(app,b,version,edit))
  await assert.rejects(app.request(second,'session',{action:'restore',threadId:a}),{status:403})
  await suggest(app,a,version,edit)
  assert.equal(app.current,second)
  assert.equal(app.state(first).suggestions.length,1)
  assert.equal(app.state(second).suggestions.length,0)
  assert.equal((await read(app,a)).text,'相同正文')
  assert.equal((await read(app,b)).text,'相同正文')
})

test('a proposal on a blank draft survives restart and only the reviewer can apply it',async t=>{
  const {app,a,restart}=setup(t)
  await openDraft(app,a)
  const {version}=await read(app,a)
  const edit={before:'',after:'# 草稿\n\n第一段'}
  assert.equal((await suggest(app,a,version,edit)).added,1)
  assert.equal((await suggest(app,a,version,edit)).added,0)
  const next=await restart()
  await next.command({action:'open',docId:app.current.doc.id})
  const {suggestions,version:current,session}=next.state(next.current)
  assert.equal(session.kind,'ordinary')
  assert.equal(suggestions.length,1)
  const accept={documentId:next.current.doc.id,ids:[suggestions[0].id],decision:'accept',version:current}
  await assert.rejects(next.fromThread({action:'decide',threadId:a,...accept}))
  assert.equal(disk(next),'')
  assert.equal((await read(next,a)).text,'')
  await next.request(next.current,'decide',accept)
  assert.equal(disk(next),edit.after)
  assert.equal((await next.fromThread({threadId:a,action:'status'})).pending,0)
})

test('an older history verification cannot publish a destination or replace the saved binding',async t=>{
  const {app,a,b,events,restart}=setup(t)
  await openDraft(app,a)
  const source=app.current
  const target=(await app.request(source,'session',{action:'new'})).session.currentId
  await open(app,a)
  const verify=Promise.withResolvers()
  app.bridge.verify=()=>verify.promise
  events.length=0
  const pending=app.pageRequest(source,source.key,'session',{
    action:'restore',threadId:target,documentId:source.doc.id,currentId:a
  })
  await openDraft(app,b)
  const latest=app.current.doc.id
  verify.resolve(true)
  const result=await pending
  assert.equal(result.browserUrl,undefined)
  assert.equal(result.openUrl,undefined)
  assert.deepEqual(events.map(e=>e.docId),[latest])
  assert.equal(source.task.data.current,a)
  assert.equal((await restart()).library.sessionOwner(source.task.id).data.current,a)
})

for (const stage of ['project lookup','creation']) {
  test('a newer open wins while a previous sidebar waits for '+stage,async t=>{
    const {app,a,b,events,created,restart}=setup(t)
    await openDraft(app,a)
    const source=app.current
    const entered=Promise.withResolvers(), release=Promise.withResolvers()
    const method=stage==='creation' ? 'create' : 'ordinaryProject'
    const original=app.bridge[method]
    app.bridge[method]=async data=>{
      entered.resolve()
      await release.promise
      return original(data)
    }
    const pending=app.pageRequest(source,source.key,'session',{
      action:'new',kind:'readonly',documentId:source.doc.id,currentId:a
    })
    await entered.promise
    events.length=0
    await openDraft(app,b)
    const latest=app.current.doc.id
    release.resolve()
    assert.deepEqual(await pending,{cancelled:true})
    assert.equal(created.length,stage==='creation' ? 1 : 0)
    assert.deepEqual(events.map(e=>e.docId),[latest])
    assert.equal(app.list().currentId,latest)
    assert.equal(app.list().recent[0].id,latest)
    assert.equal((await restart()).list().recent[0].id,latest)
  })
}

test('a new read-only chat inherits the ordinary chat project and keeps its own private copy',async t=>{
  const {app,a,project,created}=setup(t)
  const other={...project,id:randomUUID()}
  app.bridge.projects=async()=>[project,other]
  await app.command({action:'setDefaultProject',projectId:other.id})
  await openDraft(app,a)
  const v=app.current
  const lookup=app.bridge.ordinaryProject
  app.bridge.ordinaryProject=async()=>{throw Error('无法确认当前工程。')}
  await assert.rejects(app.request(v,'session',{action:'new'}),/无法确认当前工程/)
  assert.equal(created.length,0)
  assert.equal(v.task.data.current,a)
  assert.equal(v.session.kind,'ordinary')
  app.bridge.ordinaryProject=lookup
  await app.request(v,'session',{action:'new'})
  assert.equal(created[0].project.id,project.id)
  assert.equal(created[0].cwd,v.task.cwd)
  assert(created[0].instructions.includes(join(v.task.cwd,'current.md')))
  assert.equal(app.library.defaultProject.id,other.id)
  assert(!JSON.stringify(app.state(v)).includes(project.path))
  await app.request(v,'session',{action:'new'})
  assert.equal(created[1].project.id,project.id)
})

test('an explicit Codex-default chat is bound as ordinary, survives restart and keeps the draft and suggestions',async t=>{
  const {app,project,allowed,created,restart}=setup(t)
  await app.command({action:'setDefaultProject',projectId:project.id})
  await app.command({action:'newDraft'})
  const v=app.current,old=v.task.data.current
  await save(app,'原稿')
  const choice={action:'new',kind:'ordinary',currentId:old,documentId:v.doc.id}
  await assert.rejects(app.request(v,'session',{...choice,kind:'write'}),/权限模式/)
  await assert.rejects(app.request(v,'session',{...choice,currentId:null}),/会话已变化/)
  assert.equal(created.length,1)
  const result=await app.request(v,'session',choice)
  const current=result.session.currentId
  allowed.add(current)
  assert.equal(created[1].cwd,project.path)
  assert.match(created[1].instructions,/审阅/)
  assert(!created[1].instructions.includes(v.task.cwd))
  assert.equal(result.session.kind,'ordinary')
  assert.equal(result.session.history[0].kind,'readonly')
  assert(!v.watching.has(current))
  assert.equal(app.library.ordinaryOwner(current)?.id,v.task.id)
  const source=await read(app,current)
  assert.equal(source.text,'原稿')
  await suggest(app,current,source.version,{before:'原稿',after:'新稿'})
  const other=await app.request(v,'session',{action:'new',kind:'readonly',currentId:current})
  assert.equal(other.session.kind,'readonly')
  assert.equal(other.suggestions.length,1)
  await restore(app,v,current)
  const next=await restart()
  await open(next,current)
  assert.equal(next.current.task.id,v.task.id)
  assert.equal(next.state(next.current).session.kind,'ordinary')
  assert.equal(next.state(next.current).suggestions.length,1)
  assert.equal(disk(next),'原稿')
})

test('failed ordinary creation cannot replace the active chat or reuse an existing binding',async t=>{
  const {app,a}=setup(t)
  await openDraft(app,a)
  const v=app.current
  const before=app.state(v).session
  for (const create of [async()=>{throw Error('工程不可用')},async()=>a]) {
    app.bridge.create=create
    await assert.rejects(app.request(v,'session',{action:'new',kind:'ordinary',currentId:a}))
    assert.deepEqual(app.state(v).session,before)
  }
})

test('switching to read-only suspends ordinary access and restoring checks the correct session type',async t=>{
  const {app,a,allowed,verified}=setup(t)
  await openDraft(app,a)
  const {version}=await read(app,a)
  const edit={before:'',after:'待审内容'}
  await suggest(app,a,version,edit)
  const switchTo=threadId=>restore(app,app.current,threadId)
  const other=await app.request(app.current,'session',{action:'new'})
  const managed=app.current.doc.data.current
  assert.equal(other.session.kind,'readonly')
  assert.equal(other.session.history[0].kind,'ordinary')
  assert.equal(other.session.history[0].id,a)
  assert.match(other.session.history[0].title,/^会话 · /)
  await assert.rejects(read(app,a),{status:409})
  await assert.rejects(suggest(app,a,version,edit),{status:409})
  allowed.delete(a)
  await assert.rejects(switchTo(a))
  assert.equal(app.current.doc.data.current,managed)
  allowed.add(a)
  const restored=await switchTo(a)
  assert.equal(restored.session.kind,'ordinary')
  assert.equal(restored.session.history[0].kind,'readonly')
  assert.equal(restored.session.history[0].id,managed)
  assert.match(restored.session.history[0].title,/^会话 · /)
  assert.equal(restored.suggestions.length,1)
  assert.deepEqual(verified,[])
  assert.equal((await switchTo(managed)).session.kind,'readonly')
  assert.deepEqual(verified,[managed])
  await open(app,a)
  assert.equal(app.current.doc.data.current,a)
  assert.equal(app.list().drafts.length,1)
  assert.equal(disk(app),'')
})

function threadList(app,records) {
  const createdAt=Date.now()
  app.bridge.listThreads=async ({threadId,query=''}={})=>({
    threads:records.filter(s=>(!threadId || s.id===threadId) && s.title.includes(query))
      .map(s=>({kind:'ordinary',createdAt,project:'写作',...s}))
  })
}
const options=(app,v,query='')=>app.request(v,'bindoptions',{documentId:v.doc.id,query})
const bind=(app,v,threadKey,currentId=v.task.data.current)=>app.request(v,'bindsession',{
  documentId:v.doc.id,threadKey,currentId
})
const transfer=(app,v,threadKey)=>app.request(v,'bindsession',{
  documentId:v.doc.id,threadKey,currentId:v.task.data.current,transfer:true
})

test('an explicit rejection by the ordinary verifier denies reads, opens and new bindings',async t=>{
  const {app,a,b,events}=setup(t)
  await openDraft(app,a)
  await save(app,'原稿')
  const v=app.current
  threadList(app,[{id:b,title:'未通过核对'}])
  const {items:[choice]}=await options(app,v)
  events.length=0
  app.bridge.checkOrdinary=async()=>false
  await assert.rejects(read(app,a),/核对/)
  await assert.rejects(open(app,b),/核对/)
  await assert.rejects(bind(app,v,choice.key),/核对/)
  assert.deepEqual(events,[])
  assert.equal(app.list().drafts.length,1)
  assert.equal(v.task.data.current,a)
  assert.equal(app.library.ordinaryOwner(b),undefined)
})

test('a pending read from an unbound chat cannot acquire access from a later binding',async t=>{
  const {app,a,b}=setup(t)
  await openDraft(app,a)
  await save(app,'绑定后才能读取')
  const v=app.current
  threadList(app,[{id:b,title:'新会话'}])
  const {items:[choice]}=await options(app,v)
  const check=app.bridge.checkOrdinary, wait=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>wait.promise
  const pending=read(app,b)
  app.bridge.checkOrdinary=check
  await bind(app,v,choice.key)
  wait.resolve(true)
  await assert.rejects(pending,{status:409})
  assert.equal((await read(app,b)).text,'绑定后才能读取')
})

test('binding an existing chat keeps both ordinary chats on the same document after restart',async t=>{
  const {app,a,b,created,verified,polled,restart}=setup(t)
  await openDraft(app,a)
  const v=app.current
  await app.request(v,'create',{documentId:v.doc.id,name:'第二篇.md'})
  await save(app,'正文')
  const {version}=await read(app,a)
  await suggest(app,a,version,{before:'正文',after:'待审内容'})
  const documentId=v.doc.id, pending=app.state(v).suggestions[0].id
  threadList(app,[{id:a,title:'原会话'},{id:b,title:'简历优化',preview:'不显示正文',cwd:'/private'}])
  const {items}=await options(app,v)
  assert.equal(items.length,1)
  const [item]=items
  assert.equal(item.title,'简历优化')
  assert.equal(item.project,'写作')
  assert(item.key && item.key!==b)
  assert(!JSON.stringify(items).includes('不显示正文'))
  assert(!JSON.stringify(items).includes('/private'))
  assert.equal(v.task.data.current,a)
  const state=await bind(app,v,item.key)
  assert.equal(state.session.currentId,b)
  assert.equal(state.session.kind,'ordinary')
  assert.deepEqual(state.session.history.map(s=>s.id),[a])
  const url=new URL(state.openUrl)
  assert.equal(url.pathname,'/'+b)
  assert.equal(url.searchParams.get('browserUrl'),v.url)
  assert.equal((await options(app,v)).items.length,0)
  await assert.rejects(read(app,a))
  assert.equal((await read(app,b)).text,'正文')

  const next=await restart()
  for (const id of [a,b]) {
    await open(next,id)
    assert.equal(next.current.doc.id,documentId)
    assert.equal(next.current.task.data.current,id)
    assert.deepEqual(next.state(next.current).suggestions.map(s=>s.id),[pending])
    assert.equal(disk(next),'正文')
  }
  await next.request(next.current,'unbind',{documentId,threadId:a,currentId:b})
  await assert.rejects(read(next,a))
  assert.equal((await read(next,b)).text,'正文')
  next.poll()
  assert.deepEqual([created,verified,polled],[[],[],[]])
})

test('rebinding a detached read-only chat verifies its original task and ignores earlier turns',async t=>{
  const {app,created,restart}=setup(t)
  app.addresses.pin(12345)
  await app.command({action:'new'})
  await save(app,'原文')
  const v=app.current, documentId=v.doc.id, id=v.task.data.current
  await app.request(v,'unbind',{documentId,threadId:id,currentId:id})
  const next=await restart(), restored=next.resolveView(v.key)
  clearInterval(next.timer) // Control exactly which turns arrive on the first poll.
  threadList(next,[{id,title:'整理资料',kind:'readonly'}])
  const checked=[]
  next.bridge.reverify=async ({threadId,cwd})=>{
    checked.push({threadId,cwd})
    return ['old']
  }
  const {items:[item]}=await options(next,restored)
  const state=await bind(next,restored,item.key)
  assert.deepEqual(checked,[{threadId:id,cwd:v.task.cwd}])
  assert.equal(state.session.currentId,id)
  assert.equal(next.library.managedBinding(id),v.task.id)
  assert(restored.watching.has(id))
  const turns=['old','new'].map(turnId=>({id:turnId,text:
    '```diff\n@@ '+restored.doc.synced+' @@\n-原文\n+'+turnId+'\n```'}))
  next.bridge.read=async()=>({turns,busy:false})
  next.poll()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(next.state(restored).suggestions.map(s=>s.after),['new'])
  assert.equal(readFileSync(restored.doc.path,'utf8'),'原文')
  assert.equal(created.length,1)
})

test('binding search keeps pagination private and invalidates choices when the search changes',async t=>{
  const {app,a,b}=setup(t)
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  const first={id:b,title:'简历',kind:'ordinary'}
  const second={id:randomUUID(),title:'简历润色',kind:'ordinary'}
  app.bridge.listThreads=async ({cursor,query})=>{
    if (query!=='简历') return {threads:[]}
    return cursor==='secret' ? {threads:[first,second]} : {threads:[first],nextCursor:'secret'}
  }
  const {items:[item],nextCursor}=await options(app,v,'简历')
  assert(nextCursor && nextCursor!=='secret')
  const page=cursor=>app.request(v,'bindoptions',{documentId,query:'简历',cursor})
  await assert.rejects(page('secret'))
  assert.deepEqual((await page(nextCursor)).items.map(s=>s.title),['简历润色'])
  assert.deepEqual((await options(app,v,'其他')).items,[])
  await assert.rejects(page(nextCursor))
  await assert.rejects(bind(app,v,item.key))
  assert.equal(v.task.data.current,a)
})

test('binding rejects forged or stale choices, archived chats and invalid ordinary sessions',async t=>{
  const {app,a,b,allowed,created}=setup(t)
  await openDraft(app,a)
  const v=app.current, records=[{id:b,title:'简历优化'}]
  threadList(app,records)
  const key=async ()=>(await options(app,v,'简历')).items[0].key
  await assert.rejects(bind(app,v,await key(),null))
  await assert.rejects(bind(app,v,b))
  const stale=await key()
  await app.request(v,'create',{documentId:v.doc.id,name:'新文件.md'})
  await assert.rejects(bind(app,v,stale))
  const archived=await key()
  const removed=records.pop()
  await assert.rejects(bind(app,v,archived))
  records.push(removed)
  const invalid=await key()
  allowed.delete(b)
  await assert.rejects(bind(app,v,invalid))
  assert.equal(v.task.data.current,a)
  assert.deepEqual(app.state(v).session.history,[])
  assert.equal(created.length,0)
})

test('a chat claimed by another task after listing cannot be taken over by a stale choice',async t=>{
  const {app,a,b}=setup(t)
  await openDraft(app,a)
  const v=app.current
  threadList(app,[{id:b,title:'求职'}])
  const {items:[free]}=await options(app,v)
  await openDraft(app,b)
  const other=app.current
  await assert.rejects(bind(app,v,free.key))
  const {items:[claimed]}=await options(app,v)
  assert(claimed.boundTo)
  await assert.rejects(bind(app,v,claimed.key))
  assert.equal(v.task.data.current,a)
  assert.equal(other.task.data.current,b)
  assert.deepEqual(app.state(other).session.history,[])
})

test('confirmed transfer moves one ordinary chat, keeping both tasks and pending reviews separate',async t=>{
  const {app,a,b,created,restart}=setup(t)
  app.addresses.pin(12345)
  await openDraft(app,a)
  const source=app.current
  await save(app,'求职原稿')
  const {version}=await read(app,a)
  await suggest(app,a,version,{before:'求职原稿',after:'只留在求职任务'})
  await app.request(source,'session',{action:'new'})
  const remaining=source.task.data.current
  await open(app,a)
  await openDraft(app,b)
  await save(app,'面试原稿')
  const target=app.current
  threadList(app,[{id:a,title:'简历优化'}])
  const {items:[item]}=await options(app,target)
  assert(item.boundTo)
  // A read begun under the old binding must never return the new task's document.
  const check=app.bridge.checkOrdinary, wait=Promise.withResolvers()
  app.bridge.checkOrdinary=()=>wait.promise
  const pending=read(app,a)
  app.bridge.checkOrdinary=check
  const state=await transfer(app,target,item.key)
  wait.resolve(true)
  await assert.rejects(pending)
  assert.equal(state.session.currentId,a)
  assert.deepEqual(state.session.history.map(s=>s.id),[b])
  assert.deepEqual(state.suggestions,[])
  assert.equal((await read(app,a)).text,'面试原稿')
  const old=app.state(source)
  assert.equal(old.session.currentId,remaining)
  assert.equal(old.session.status,'connected')
  assert.equal(old.session.detached,false)
  assert.deepEqual(old.session.history,[])
  assert.equal(new URL(state.openUrl).pathname,'/'+a)
  assert.equal(new URL(state.openUrl).searchParams.get('browserUrl'),target.url)
  assert.equal(old.suggestions[0].after,'只留在求职任务')
  assert.equal(readFileSync(source.doc.path,'utf8'),'求职原稿')
  assert.equal(readFileSync(target.doc.path,'utf8'),'面试原稿')

  const next=await restart()
  assert.equal(next.library.sessionOwner(source.task.id).data.current,remaining)
  for (const threadId of [a,b]) {
    await open(next,threadId)
    assert.equal(next.current.doc.id,target.doc.id)
    assert.equal(disk(next),'面试原稿')
  }
  await open(next,remaining)
  assert.equal(next.current.doc.id,source.doc.id)
  assert.equal(disk(next),'求职原稿')
  assert.equal(next.state(next.current).suggestions.length,1)
  assert.equal(created.length,1)
})

test('transferring a historical ordinary chat preserves the original task’s active session',async t=>{
  const {app,a,b,restart}=setup(t)
  await openDraft(app,a)
  const source=app.current
  await app.request(source,'session',{action:'new'})
  const active=source.task.data.current
  await openDraft(app,b)
  const next=await restart()
  await open(next,b)
  threadList(next,[{id:a,title:'历史会话'}])
  const {items:[item]}=await options(next,next.current)
  await transfer(next,next.current,item.key)
  assert.equal(next.library.ordinaryOwner(a).id,next.current.task.id)
  const again=await restart()
  const old=again.library.sessionOwner(source.task.id)
  assert.equal(old.data.current,active)
  assert.deepEqual(old.data.sessions.map(s=>s.id),[active])
})

test('transferring the current chat from a closed task restores its history without opening a second window',async t=>{
  const {app,a,b,restart,events,created}=setup(t)
  await openDraft(app,a)
  const source=app.current
  const remaining=(await app.request(source,'session',{action:'new'})).session.currentId
  await open(app,a)
  await openDraft(app,b)
  const next=await restart()
  await open(next,b)
  const target=next.current, count=events.length
  assert(!next.views.has(source.task.id))
  threadList(next,[{id:a,title:'简历优化'}])
  const {items:[item]}=await options(next,target)
  const state=await transfer(next,target,item.key)
  assert.equal(state.session.currentId,a)
  assert.equal(next.current,target)
  assert.equal(events.length,count)
  assert.equal(created.length,1)
  const restarted=await restart()
  assert.equal(restarted.library.sessionOwner(source.task.id).data.current,remaining)
  assert.equal(restarted.library.sessionOwner(target.task.id).data.current,a)
})

for (const action of ['transfer','unbind']) {
  test('a newer open supersedes a pending '+action+' before replacement verification commits',async t=>{
    const {app,a,b,allowed,restart}=setup(t)
    const c=randomUUID()
    allowed.add(c)
    await openDraft(app,a)
    const source=app.current
    await app.request(source,'session',{action:'new'})
    await open(app,a)
    const key=source.key
    const entered=Promise.withResolvers(), release=Promise.withResolvers()
    app.bridge.activeThreadIds=async ids=>{
      entered.resolve()
      await release.promise
      return new Set(ids)
    }
    let pending
    if (action==='transfer') {
      await openDraft(app,b)
      threadList(app,[{id:a,title:'原会话'}])
      const {items:[choice]}=await options(app,app.current)
      pending=transfer(app,app.current,choice.key)
    } else pending=unbindCurrent(app,source)
    await entered.promise
    await openDraft(app,c)
    const latest=app.current.doc.id
    release.resolve()
    const result=await pending.catch(error=>({status:error.status}))
    assert.equal(result.openUrl,undefined)
    assert.equal(result.status,409)
    assert.equal(app.list().currentId,latest)
    assert.equal(source.task.data.current,a)
    assert.equal(app.addresses.threads.get(key),a)
    const next=await restart()
    assert.equal(next.library.ordinaryOwner(a).id,source.task.id)
    assert.equal(next.library.sessionOwner(source.task.id).data.current,a)
  })
}

test('a transfer confirmation applies only to the owner shown when the chat was selected',async t=>{
  const {app,a,b,allowed}=setup(t)
  const c=randomUUID()
  allowed.add(c)
  await openDraft(app,a)
  await openDraft(app,b)
  const target=app.current
  threadList(app,[{id:a,title:'简历优化'}])
  const {items:[before]}=await options(app,target)
  await openDraft(app,c)
  const other=app.current
  const {items:[fresh]}=await options(app,other)
  await transfer(app,other,fresh.key)
  await assert.rejects(transfer(app,target,before.key))
  assert.equal(app.library.ordinaryOwner(a).id,other.task.id)
  assert.equal(target.task.data.current,b)
  assert.deepEqual(app.state(target).session.history,[])
})

test('verified desktop history opens the selected chat once and puts the former chat first in history',async t=>{
  const {app,a,events,created}=setup(t)
  await openDraft(app,a)
  const v=app.current
  const id=(await app.request(v,'session',{action:'new'})).session.currentId
  await restore(app,v,a)
  events.length=0
  app.bridge.verify=async()=>{throw Object.assign(Error(),{code:'BUSY'})}
  await assert.rejects(restore(app,v,id),/只读权限/)
  assert.equal(v.task.data.current,a)
  assert.equal(events.length,0)
  app.bridge.verify=async()=>({desktopReadOnly:true})
  const result=await restore(app,v,id)
  assert.equal(result.openUrl,undefined) // no duplicate browser navigation
  assert.equal(result.session.currentId,id)
  assert.deepEqual(result.session.history.map(item=>item.id),[a])
  assert.match(result.session.message,/只读取回复/)
  assert.deepEqual(events,[{event:'openWorkbench',url:codexLink(id,v.url),
    browserUrl:v.url,docId:v.doc.id}])
  assert.equal(created.length,1)
  app.notify=undefined
  const fallback=await restore(app,v,a)
  assert.equal(new URL(fallback.openUrl).pathname,'/'+a)
})

test('failed transfer rolls back both task records and the binding index',async t=>{
  const {app,a,b,restart}=setup(t)
  await openDraft(app,a)
  const source=app.current
  await openDraft(app,b)
  const target=app.current
  threadList(app,[{id:a,title:'简历优化'}])
  const {items:[item]}=await options(app,target)
  const index=app.library.indexPath
  app.library.indexPath=join(app.library.home,'Records')
  await assert.rejects(transfer(app,target,item.key))
  app.library.indexPath=index
  assert.equal(source.task.data.current,a)
  assert.equal(target.task.data.current,b)
  assert.equal(app.library.ordinaryOwner(a).id,source.task.id)
  const next=await restart()
  for (const [id,v] of [[a,source],[b,target]]) {
    await open(next,id)
    assert.equal(next.current.doc.id,v.doc.id)
    assert.deepEqual(next.state(next.current).session.history,[])
  }
})

test('unlinking ordinary history from a sibling document preserves the current chat, files and pending edits',async t=>{
  const {app,a,restart,created}=setup(t)
  await openDraft(app,a)
  const v=app.current, first=v.doc
  await save(app,'原稿')
  await app.request(v,'create',{documentId:first.id,name:'正文.md'})
  await save(app,'第二篇')
  const {version}=await read(app,a)
  await suggest(app,a,version,{before:'第二篇',after:'待审稿'})
  await app.request(v,'session',{action:'new'})
  const currentId=v.task.data.current, documentId=v.doc.id
  const result=await app.request(v,'unbind',{documentId,threadId:a,currentId})
  assert.equal(result.session.currentId,currentId)
  assert.equal(result.openUrl,undefined)
  assert.deepEqual(result.session.history,[])
  assert.equal(v.task.ordinaryThreadId,undefined)
  assert(v.watching.has(currentId))
  await assert.rejects(read(app,a))
  await assert.rejects(app.request(v,'session',{action:'restore',threadId:a}))

  const next=await restart()
  await open(next,currentId)
  const state=next.state(next.current)
  assert.equal(state.id,documentId)
  assert.equal(state.suggestions.length,1)
  assert.deepEqual(state.session.history,[])
  assert.equal(readFileSync(first.path,'utf8'),'原稿')
  assert.equal(disk(next),'第二篇')
  assert.equal(created.length,1)
  const owner=next.library.index.find(item=>item.id===v.task.id)
  assert.equal(owner.ordinaryThreadId,undefined)
  assert.deepEqual(owner.threadIds,[currentId])
  await assert.rejects(read(next,a))
})

test('unlinking follows the last successful history selection across restart, not creation or lookup order',async t=>{
  const {app,a,restart,created,events}=setup(t)
  await openDraft(app,a)
  const v=app.current
  await save(app,'保留正文')
  const {version}=await read(app,a)
  await suggest(app,a,version,{before:'保留正文',after:'待审内容'})
  const earlier=(await app.request(v,'session',{action:'new'})).session.currentId
  const latest=(await app.request(v,'session',{action:'new'})).session.currentId
  const chosen=await restore(app,v,a)
  assert.equal(new URL(events.at(-1).url).pathname,'/'+a)
  assert.equal(chosen.openUrl,undefined)
  assert.equal(chosen.session.currentId,a)
  await restore(app,v,latest)
  const verify=app.bridge.verify
  app.bridge.verify=async()=>{throw Error('权限未确认')}
  await assert.rejects(restore(app,v,earlier))
  assert.equal(v.task.data.current,latest)
  app.bridge.verify=verify
  const next=await restart()
  await open(next,latest)
  const restored=next.current
  next.bridge.activeThreadIds=async()=>new Set([earlier,a])
  const state=await unbindCurrent(next,restored)
  assert.equal(state.session.currentId,a)
  assert.equal(state.session.kind,'ordinary')
  assert.equal(state.session.status,'connected')
  assert.deepEqual(state.session.history.map(s=>s.id),[earlier])
  const url=new URL(state.openUrl)
  assert.equal(url.pathname,'/'+a)
  assert.equal(url.searchParams.get('browserUrl'),restored.url)
  assert.equal(state.id,v.doc.id)
  assert.equal(state.suggestions[0].after,'待审内容')
  assert.equal((await read(next,a)).text,'保留正文')
  assert.equal(next.library.managedBinding(latest),undefined)
  assert(!restored.watching.has(latest))
  await assert.rejects(restore(next,restored,earlier,latest),{status:409})
  assert.equal(restored.task.data.current,a)
  assert.equal(created.length,2)
})

test('automatic switching skips archived and unverifiable chats but keeps them in history',async t=>{
  const {app,a,created}=setup(t)
  await openDraft(app,a)
  const v=app.current
  const create=async()=>(await app.request(v,'session',{action:'new'})).session.currentId
  const keep=await create(), unavailable=await create(), archived=await create()
  await restore(app,v,a)
  const removed=await create()
  const attempts=[]
  app.bridge.activeThreadIds=async ids=>new Set(ids.filter(id=>id!==archived))
  app.bridge.checkOrdinary=async id=>{attempts.push(id);throw Error('会话不可用')}
  app.bridge.verify=async ({threadId})=>{
    attempts.push(threadId)
    if (threadId===unavailable) throw Error('无法确认权限')
    return true
  }
  const state=await unbindCurrent(app,v)
  assert.deepEqual(attempts,[a,unavailable,keep])
  assert.equal(state.session.currentId,keep)
  assert.equal(state.session.status,'connected')
  assert.equal(new URL(state.openUrl).pathname,'/'+keep)
  assert.deepEqual(new Set(state.session.history.map(s=>s.id)),new Set([a,unavailable,archived]))
  assert(!v.watching.has(removed))
  assert(v.watching.has(keep))
  assert.equal(created.length,4)
})

test('a verified directory change follows only the selected read-only chat across restart',async t=>{
  for (const action of ['restore','unbind']) await t.test(action,async t=>{
    const {app,a,project,restart,created}=setup(t)
    await openDraft(app,a)
    const v=app.current
    const older=(await app.request(v,'session',{action:'new'})).session.currentId
    const moved=(await app.request(v,'session',{action:'new'})).session.currentId
    await restore(app,v,a)
    const original={id:project.id,path:project.path}
    const updated={id:project.id,path:mkdtempSync(join(project.path,'moved-'))}
    const attempts=[]
    app.bridge.verify=async ({threadId,cwd,current,project})=>{
      attempts.push({threadId,cwd,current,project:{...project}})
      return current ? true : {project:updated}
    }
    const state=action==='restore' ? await restore(app,v,moved) : await unbindCurrent(app,v)
    assert.equal(state.session.currentId,moved)
    assert.equal(state.session.status,'connected')
    assert(!JSON.stringify(state).includes(updated.path))
    const next=await restart()
    await open(next,moved)
    const sessions=next.current.task.data.sessions
    assert.deepEqual(sessions.find(s=>s.id===moved).project,updated)
    assert.deepEqual(sessions.find(s=>s.id===older).project,original)
    assert.deepEqual(attempts,[
      {threadId:moved,cwd:created[1].cwd,current:false,project:original},
      {threadId:moved,cwd:created[1].cwd,current:true,project:updated}
    ])
    assert.equal(created.length,2)
  })
})

test('a failed binding write leaves the current chat intact on manual and automatic switch',async t=>{
  const {app,a,restart,project}=setup(t)
  await openDraft(app,a)
  const previous=(await app.request(app.current,'session',{action:'new'})).session.currentId
  const current=(await app.request(app.current,'session',{action:'new'})).session.currentId
  const next=await restart()
  await open(next,current)
  const v=next.current, forgotten=[]
  const before=readFileSync(v.task.metadata,'utf8')
  next.bridge.verify=async()=>'observing'
  await assert.rejects(restore(next,v,previous),/只读/)
  assert.equal(v.task.data.current,current)
  assert.equal(readFileSync(v.task.metadata,'utf8'),before)
  next.bridge.forget=id=>forgotten.push(id)
  const moved={id:project.id,path:mkdtempSync(join(project.path,'moved-'))}
  next.bridge.verify=async()=>({project:moved})
  const original=next.library.indexPath
  next.library.indexPath=join(original,'unwritable')
  try {
    await assert.rejects(restore(next,v,previous))
    await assert.rejects(unbindCurrent(next,v))
  } finally { next.library.indexPath=original }
  assert.deepEqual(forgotten,[previous,previous])
  assert.equal(v.task.data.current,current)
  assert.equal(v.session.status,'connected')
  assert(v.watching.has(current))
  assert(!v.watching.has(previous))
  const persisted=JSON.parse(readFileSync(v.task.metadata,'utf8'))
  assert.equal(persisted.current,current)
  for (const data of [v.task.data,persisted]) {
    assert.equal(data.sessions.find(s=>s.id===previous).project.path,project.path)
  }
  assert.equal((await unbindCurrent(next,v)).session.currentId,previous)
})

async function checkBusyChat(t,app,v,currentId) {
  const {session}=app.state(v)
  assert.equal(session.currentId,currentId)
  assert.equal(session.status,'connected')
  app.bridge.setArchived=t.mock.fn()
  await assert.rejects(app.pageRequest(v,v.key,'sessionarchive',{
    documentId:v.doc.id,currentId,threadId:currentId,archived:true
  }),/正在处理请求/)
  assert.equal(app.bridge.setArchived.mock.callCount(),0)
  assert.equal(session.busy,true)
}

test('reopening a busy chat from the menu or history never marks it idle before its next poll',async t=>{
  for (const entry of ['menu','menu during poll','history']) await t.test(entry,async t=>{
    const {app,a,verified}=setup(t)
    clearInterval(app.timer)
    await openDraft(app,a)
    const v=app.current, documentId=v.doc.id
    const {currentId}=(await app.request(v,'session',{action:'new'})).session
    const reply=Promise.withResolvers()
    app.bridge.read=()=>reply.promise
    app.poll()
    if (entry==='menu during poll') await app.command({action:'open',docId:documentId})
    reply.resolve({busy:true,turns:[]})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(app.state(v).session.busy,true)
    if (entry==='menu') await app.command({action:'open',docId:documentId})
    if (entry==='history') {
      await restore(app,v,a)
      assert.equal(app.state(v).session.busy,false)
      await restore(app,v,currentId)
    }
    assert.deepEqual(verified,entry==='history'?[currentId]:[])
    await checkBusyChat(t,app,v,currentId)
    app.bridge.read=async()=>({busy:false,turns:[]})
    app.poll()
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(app.state(v).session.busy,false)
  })
})

test('a failed or superseded switch keeps the latest poll from the original conversation',async t=>{
  for (const outcome of ['failed','superseded']) await t.test(outcome,async t=>{
    const {app,a}=setup(t)
    clearInterval(app.timer)
    await openDraft(app,a)
    const v=app.current
    const {currentId}=(await app.request(v,'session',{action:'new'})).session
    const reply=Promise.withResolvers(), verification=Promise.withResolvers()
    app.bridge.read=()=>reply.promise
    app.bridge.checkOrdinary=()=>verification.promise
    app.poll()
    const switching=restore(app,v,a)
    assert.equal(app.state(v).session.status,'connecting')
    reply.resolve({busy:true,turns:[]})
    await new Promise(resolve=>setImmediate(resolve))
    if (outcome==='failed') {
      verification.reject(Error('无法核对会话'))
      await assert.rejects(switching,/无法核对会话/)
    } else {
      await app.command({action:'newDraft'})
      verification.resolve(true)
      assert.deepEqual(await switching,{cancelled:true})
      assert.notEqual(app.current,v)
    }
    await checkBusyChat(t,app,v,currentId)
  })
})

test('repeated history switches share a slow read but never collect from the replaced watcher',async t=>{
  const {app,a}=setup(t)
  clearInterval(app.timer)
  await openDraft(app,a)
  const v=app.current
  const {currentId}=(await app.request(v,'session',{action:'new'})).session
  await save(app,'原文')
  const held=Promise.withResolvers(), reads=[]
  const answer=(id,after)=>({id,text:'```diff\n@@ '+v.doc.synced+' @@\n-原文\n+'+after+'\n```'})
  app.bridge.read=(id,after)=>{
    reads.push({id,after})
    return held.promise
  }
  app.poll()
  for (let i=0;i<8;i++) {
    await restore(app,v,a)
    await restore(app,v,currentId)
    app.poll()
  }
  held.resolve({busy:true,checkedThrough:'old',turns:[answer('old','旧建议')]})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(reads.length,1)
  assert.equal(v.session.busy,false)
  assert.deepEqual(app.state(v).suggestions,[])
  app.bridge.read=async(id,after)=>{
    reads.push({id,after})
    return {busy:false,checkedThrough:'new',turns:after ? [] : [answer('new','新建议')]}
  }
  app.poll()
  await new Promise(resolve=>setImmediate(resolve))
  v.watching.get(currentId).next=0
  app.poll()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(reads.map(r=>r.after),[undefined,undefined,'new'])
  assert(reads.every(r=>r.id===currentId))
  assert.deepEqual(app.state(v).suggestions.map(s=>s.after),['新建议'])
  assert.equal(disk(app),'原文')
})

test('archiving a background read-only chat releases verification without changing the active chat',async t=>{
  const {app,a}=setup(t)
  clearInterval(app.timer)
  await openDraft(app,a)
  const v=app.current
  const {currentId:threadId}=(await app.request(v,'session',{action:'new'})).session
  await restore(app,v,a)
  const forgotten=[]
  app.bridge.forget=id=>forgotten.push(id)
  app.bridge.setArchived=async()=>{}
  await app.request(v,'sessionarchive',{documentId:v.doc.id,currentId:a,threadId,archived:true})
  assert.deepEqual(forgotten,[threadId])
  assert(!v.watching.has(threadId))
  assert.equal(app.state(v).session.currentId,a)
})

test('a pending automatic switch keeps new edits and excludes overlapping session changes',async t=>{
  const {app,a,created}=setup(t)
  await openDraft(app,a)
  const v=app.current
  const current=(await app.request(v,'session',{action:'new'})).session.currentId
  const lookup=Promise.withResolvers()
  app.bridge.activeThreadIds=()=>lookup.promise
  const switching=unbindCurrent(app,v)
  await assert.rejects(restore(app,v,a))
  await assert.rejects(unbindCurrent(app,v))
  assert.equal(v.task.data.current,current)
  await save(app,'切换期间的新编辑')
  lookup.resolve(new Set([a]))
  const state=await switching
  assert.equal(state.session.currentId,a)
  assert.equal((await read(app,a)).text,'切换期间的新编辑')
  assert.equal(created.length,1)
})

test('automatic switching never guesses an archive state, creates a chat or drops unverified history',async t=>{
  for (const failure of ['unlisted','lookup','verify']) await t.test(failure,async t=>{
    const {app,a,allowed,created}=setup(t)
    await openDraft(app,a)
    const v=app.current
    await app.request(v,'session',{action:'new'})
    if (failure==='unlisted') app.bridge.activeThreadIds=async()=>new Set()
    if (failure==='lookup') app.bridge.activeThreadIds=async()=>{throw Error('查询失败')}
    if (failure==='verify') allowed.delete(a)
    const state=await unbindCurrent(app,v)
    assert.equal(state.session.currentId,null)
    assert.equal(state.session.status,'offline')
    assert.equal(state.session.detached,true)
    assert.equal(state.openUrl,undefined)
    assert.deepEqual(state.session.history.map(s=>s.id),[a])
    allowed.add(a)
    app.bridge.activeThreadIds=async ids=>new Set(ids)
    const chosen=await restore(app,v,a)
    assert.equal(chosen.session.currentId,a)
    assert.equal(chosen.session.detached,false)
    assert.equal(created.length,1)
  })
})

test('unlinking with only archived history stops watching and refreshing stays independent',async t=>{
  const {app,a,restart,created,polled,events}=setup(t)
  app.addresses.pin(12345)
  await openDraft(app,a)
  await save(app,'保留正文')
  const v=app.current, documentId=v.doc.id
  await app.request(v,'session',{action:'new'})
  const threadId=v.task.data.current
  assert(v.watching.has(threadId))
  app.bridge.activeThreadIds=async()=>new Set()
  const count=events.length
  const state=await app.request(v,'unbind',{documentId,threadId,currentId:threadId})
  assert.equal(state.session.currentId,null)
  assert.equal(state.session.url,undefined)
  assert.deepEqual(state.session.history.map(s=>s.id),[a])
  assert(!v.watching.has(threadId))
  assert.equal(app.library.managedBinding(threadId),undefined)
  app.poll()
  assert(!polled.includes(threadId))
  assert.equal(events.length,count)

  const next=await restart()
  const restored=next.resolveView(v.key)
  assert.equal(next.state(restored).session.currentId,null)
  assert.equal(next.library.managedBinding(threadId),undefined)
  assert.equal(created.length,1)
  await open(next,a)
  assert.equal(next.current.doc.id,documentId)
  assert.equal(disk(next),'保留正文')
  await next.request(restored,'unbind',{documentId,threadId:a,currentId:a})
  await assert.rejects(read(next,a))
  assert.deepEqual(next.state(restored).session.history,[])
  assert.equal(created.length,1)
})

test('a late poll and a pending ordinary open cannot reinstate an unlinked chat',async t=>{
  const {app,a,created}=setup(t)
  await openDraft(app,a)
  await save(app,'原稿')
  const v=app.current, documentId=v.doc.id
  const late={id:'late',text:'```diff\n@@ '+v.doc.synced+' @@\n-原稿\n+迟到的建议\n```'}
  await app.request(v,'session',{action:'new'})
  const currentId=v.task.data.current
  let finishRead, finishCheck
  app.bridge.read=()=>new Promise(resolve=>{finishRead=resolve})
  app.bridge.checkOrdinary=()=>new Promise(resolve=>{finishCheck=resolve})
  app.poll()
  const pending=open(app,a)
  await app.request(v,'unbind',{documentId,threadId:a,currentId})
  finishCheck(true)
  await assert.rejects(pending,/解绑/)
  assert.equal(app.list().drafts.length,1)
  assert.equal(v.task.data.current,currentId)
  await app.request(v,'unbind',{documentId,threadId:currentId,currentId})
  finishRead({turns:[late],busy:true})
  await new Promise(resolve=>setImmediate(resolve))
  const {session,suggestions}=app.state(v)
  assert.deepEqual(suggestions,[])
  assert.equal(disk(app),'原稿')
  assert.equal(session.currentId,null)
  assert.equal(session.status,'offline')
  assert.equal(session.busy,false)
  assert.deepEqual(session.history,[])
  assert.equal(created.length,1)
})

test('a failed index write preserves the binding in memory and on restart',async t=>{
  const {app,a,restart}=setup(t)
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  const path=app.library.indexPath
  app.library.indexPath=join(app.library.home,'Records') // Cannot replace a directory with a file.
  await assert.rejects(app.request(v,'unbind',{documentId,threadId:a,currentId:a}))
  app.library.indexPath=path
  assert.equal(app.state(v).session.currentId,a)
  await read(app,a)
  const next=await restart()
  await open(next,a)
  assert.equal(next.current.doc.id,documentId)
  assert.equal(next.state(next.current).session.currentId,a)
})

test('reopening a detached folder reuses remaining history and never transfers another task’s chat',async t=>{
  const {app,a,b,created}=setup(t)
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  await app.request(v,'session',{action:'new'})
  const currentId=v.task.data.current
  app.bridge.activeThreadIds=async()=>new Set()
  await app.request(v,'unbind',{documentId,threadId:currentId,currentId})
  app.bridge.activeThreadIds=async ids=>new Set(ids)
  await openDraft(app,b)
  const other=app.current
  const choose={action:'bindFolder',docId:other.task.id,path:v.workspace.folder}
  await app.command(choose)
  assert.equal(app.current,v)
  assert.equal(v.task.data.current,a)
  assert.equal(created.length,1)
  await app.request(v,'unbind',{documentId,threadId:a,currentId:a})
  await open(app,b)
  await app.command(choose)
  assert.equal(app.current.doc.id,documentId)
  assert.equal(created.length,2)
  assert(![a,b,currentId].includes(v.task.data.current))
  assert.equal(other.task.data.current,b)
})

test('unlinking rejects foreign chats and stale document or session selections',async t=>{
  const {app,a,b}=setup(t)
  await openDraft(app,b)
  const other=app.current
  await openDraft(app,a)
  const v=app.current, documentId=v.doc.id
  await app.request(v,'session',{action:'new'})
  const currentId=v.task.data.current
  for (const body of [
    {threadId:b,currentId,documentId},
    {threadId:a,currentId:a,documentId},
    {threadId:a,currentId,documentId:other.doc.id},
  ]) await assert.rejects(app.request(v,'unbind',body))
  assert.equal(app.state(other).session.currentId,b)
  assert.equal(app.state(v).session.currentId,currentId)
  assert.deepEqual(app.state(v).session.history.map(s=>s.id),[a])
})

test('a legacy managed chat opens the associated file, including from its history, without creating a draft',async t=>{
  const {app,restart,created,events,verified}=setup(t)
  const path=join(app.library.home,'已有.md')
  writeFileSync(path,'本地文件')
  const {docId}=await app.command({action:'open',path})
  const original=app.current.doc.data.current
  await app.request(app.current,'session',{action:'new'})
  const second=app.current.doc.data.current
  const index=app.library.index.map(({threadIds,...other})=>other)
  writeFileSync(app.library.indexPath,JSON.stringify(index))
  const next=await restart()
  await open(next,original)
  assert.equal(next.current.doc.id,docId)
  assert.equal(disk(next),'本地文件')
  assert.equal(new URL(events.at(-1).url).pathname,'/'+original)
  await open(next,original)
  assert.deepEqual(verified,[original])
  await assert.rejects(read(next,original),{status:403})
  await assert.rejects(suggest(next,original,next.current.doc.synced,{before:'本地文件',after:'改稿'}),{status:403})
  await open(next,second)
  assert.equal(next.current.doc.data.current,second)
  assert.deepEqual(verified,[original,second])
  assert.equal(next.list().drafts.length,0)
  assert.equal(created.length,2)
  assert.equal(next.current.doc.data.pending.length,0)
})

test('missing managed files and failed verification never fall through to creating an ordinary draft',async t=>{
  const {app,restart,allowed,created,events}=setup(t)
  await app.command({action:'new'})
  const {doc}=app.current, id=doc.data.current
  allowed.add(id)
  const next=await restart()
  next.bridge.verify=async()=>{ throw Error('无法核对会话') }
  await assert.rejects(open(next,id),/无法核对会话/)
  assert.equal(next.list().drafts.length,1)
  unlinkSync(doc.path)
  await assert.rejects(open(next,id),/找不到文档/)
  assert.equal(next.list().drafts.length,0)
  assert.equal(events.length,0)
  assert.equal(created.length,1)
})

test('opening a document from either its ordinary or its managed thread preserves both bindings',async t=>{
  const {app,a,restart}=setup(t)
  await openDraft(app,a)
  await save(app,'正文')
  const id=app.current.doc.id
  await app.request(app.current,'session',{action:'new'})
  const managed=app.current.doc.data.current
  const next=await restart()
  for (const threadId of [a,managed,a,managed]) {
    await open(next,threadId)
    assert.equal(next.current.doc.id,id)
    assert.equal(next.current.doc.data.current,threadId)
    assert.equal(next.current.doc.data.sessions.length,2)
    assert.equal(next.list().drafts.length,1)
    assert.equal(disk(next),'正文')
  }
})

test('versioned proposals reject invalid batches and preserve concurrent hand edits during review',async t=>{
  const {app,a}=setup(t)
  await openDraft(app,a)
  await save(app,'原首段\n\n原末段')
  const {version}=await read(app,a)
  const first={before:'原首段',after:'新首段'}, last={before:'原末段',after:'新末段'}
  await assert.rejects(suggest(app,a,version,first,{before:'首段',after:'重叠'}))
  assert.equal(app.state(app.current).suggestions.length,0)
  await save(app,'手写首段\n\n原末段')
  await suggest(app,a,version,first,last)
  const {suggestions,version:current}=app.state(app.current)
  assert.deepEqual(suggestions.map(item=>item.conflict),[true,false])
  const decide=(decision,ids)=>app.request(app.current,'decide',{documentId:app.current.doc.id,decision,ids,version:current})
  await assert.rejects(decide('accept',suggestions.map(item=>item.id)),{status:409})
  assert.equal(disk(app),'手写首段\n\n原末段')
  await decide('reject',[suggestions[0].id])
  await decide('accept',[suggestions[1].id])
  assert.equal(disk(app),'手写首段\n\n新末段')
})
