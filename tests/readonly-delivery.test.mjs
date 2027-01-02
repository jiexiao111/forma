import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {collectReadonly} from '../service/readonly-delivery.mjs'
import {fixture} from './readonly-fixture.mjs'

const targets=[{name:'原稿.md'},{name:'子目录/原稿.md'},{name:'新稿.md',create:true}]
const changes=[
  {name:targets[0].name,edits:[{before:'正文甲',after:'修订甲'}]},
  {name:targets[1].name,edits:[{before:'正文乙',after:'修订乙'}]},
  {...targets[2],text:'新稿内容'}
]

async function batch(t) {
  const f=await fixture(t)
  const paths=targets.map(({name})=>join(f.folder,name))
  fs.mkdirSync(join(f.folder,'子目录'))
  fs.writeFileSync(paths[0],'正文甲')
  fs.writeFileSync(paths[1],'正文乙')
  const disk=()=>paths.map(file=>fs.existsSync(file) ? fs.readFileSync(file,'utf8') : null)
  const {receipt,documents}=f.cli(['prepare'],{scope:f.scope,documents:targets})
  assert.ok(receipt)
  assert.deepEqual(documents.map(d=>d.name),targets.map(d=>d.name))
  assert.deepEqual(documents.map(d=>d.text),['正文甲','正文乙',''])
  assert.deepEqual(disk(),['正文甲','正文乙',null])
  assert.ok(!f.app.library.index.some(d=>paths.includes(d.path)))
  return {...f,paths,disk,payload:{receipt,documents:changes}}
}

test('a read-only reply stages unopened namesakes and a new draft without taking over the selected document',async t=>{
  const {app,view,threadId,reply,poll,review,disk,payload}=await batch(t)
  const current=view.workspace.select('当前页',true)
  current.save({text:'继续编辑',version:current.state().version})
  app.state(view)
  const workingCopy=()=>fs.readFileSync(join(view.task.cwd,'current.md'),'utf8')
  const before=workingCopy()
  await poll(reply(payload))
  const {documents,scope}=await review()
  assert.equal(documents.length,3,view.task.notice)
  assert.equal(app.state(view).taskPendingCount,3)
  assert.ok(documents[0].items[0].batch)
  for (const change of changes) {
    const {id,items}=documents.find(d=>d.name===change.name)
    assert.equal(items.length,1)
    assert.equal(items[0].after,change.text ?? change.edits[0].after)
    assert.equal(items[0].batch,documents[0].items[0].batch)
    assert.equal(app.library.opened.get(id).data.pending[0].author,threadId)
  }
  assert.equal(view.doc,current)
  assert.equal(view.task.data.current,threadId)
  assert.equal(workingCopy(),before)
  assert.deepEqual(disk(),['正文甲','正文乙',''])
  const selection=documents.map(({id,name,items,version})=>({id,name,version,ids:items.map(i=>i.id)}))
  await app.request(view,'taskdecide',{documentId:current.id,scope,selection,decision:'accept'})
  assert.deepEqual(disk(),['修订甲','修订乙','新稿内容'])
})

test('polling the same completed turn again cannot restore a rejected suggestion',async t=>{
  const {app,view,reply,poll,review,scope,cli,disk}=await batch(t)
  const {receipt}=cli(['prepare'],{scope,documents:[targets[1]]})
  const turn=reply({receipt,documents:[changes[1]]})
  await poll(turn)
  const {documents}=await review()
  assert.equal(documents.length,1,view.task.notice)
  const [{name,id,version,items}]=documents
  await poll()
  assert.deepEqual((await review()).documents,documents)
  await app.request(view,'taskdecide',{documentId:view.doc.id,scope,decision:'reject',
    selection:[{name,id,version,ids:items.map(i=>i.id)}]})
  await poll(turn)
  assert.deepEqual((await review()).documents,[])
  assert.deepEqual(disk(),['正文甲','正文乙',null])
})

test('a changed source invalidates the whole reply before any empty draft or review entry is created',async t=>{
  const {paths,payload,reply,poll,review,disk,view}=await batch(t)
  fs.appendFileSync(paths[1],'，用户补充')
  await poll(reply(payload))
  assert.match(view.task.notice,/变化|版本/)
  assert.deepEqual((await review()).documents,[])
  assert.deepEqual(disk(),['正文甲','正文乙，用户补充',null])
})

test('a receipt is bound to its session even when two read-only chats share a task',async t=>{
  const {app,view,scope,cli,threadId,poll,reply,payload,disk,review}=await batch(t)
  await app.request(view,'session',{action:'new'})
  const other=view.task.data.current
  assert.notEqual(other,threadId)
  const {receipt}=cli(['prepare'],{scope,documents:targets},other)
  assert.notEqual(receipt,payload.receipt)
  // Even a valid receipt must not be collected via another editor on the
  // same record. Polling below uses the original verified watcher.
  assert.throws(()=>collectReadonly(view,threadId,reply(payload),false),{status:403})
  await poll(reply({...payload,receipt}))
  assert.deepEqual((await review()).documents,[])
  assert.deepEqual(disk(),['正文甲','正文乙',null])
  await poll(reply(payload))
  assert.equal((await review()).documents.length,3,view.task.notice)
  assert.equal(view.task.data.current,other)
})

test('read-only preparation rejects an unrelated scope, extra fields and paths outside the task',async t=>{
  const {folder,scope,cli}=await fixture(t)
  fs.symlinkSync('..',join(folder,'链接'))
  const input={scope,documents:[targets[2]]}
  for (const request of [{...input,scope:'other'},{...input,text:'覆盖'},
    {...input,documents:[changes[2]]},{scope,documents:[{name:'../新稿.md',create:true}]},
    {scope,documents:[{name:'链接/新稿.md',create:true}]}]) {
    assert.throws(()=>cli(['prepare'],request))
  }
  assert.ok(!fs.existsSync(join(folder,'新稿.md')))
  assert.ok(!fs.existsSync(join(folder,'..','新稿.md')))
})

test('discussion, unauthored turns, extra fields and mismatched targets cannot deliver a batch',async t=>{
  const {poll,reply,payload,disk,review,folder}=await batch(t)
  const example=reply(payload).text
  await poll({...reply(payload),text:'示例：\n'+example},{...reply(payload),text:example+'\n'+example},
    {...reply(payload),request:''},reply({...payload,version:'extra'}),
    reply({...payload,documents:[changes[0],changes[1],{...changes[2],name:'别的.md'}]}),
    reply({...payload,documents:[changes[0],changes[1],{...changes[2],name:'../越界.md'}]}))
  assert.deepEqual((await review()).documents,[])
  assert.deepEqual(disk(),['正文甲','正文乙',null])
  assert.ok(!fs.existsSync(join(folder,'别的.md')))
  assert.ok(!fs.existsSync(join(folder,'..','越界.md')))
})

test('the original read-only diff still reaches the current document',async t=>{
  const {view,poll}=await fixture(t)
  const doc=view.doc
  doc.save({text:'原文',version:doc.state().version})
  await poll({id:randomUUID(),request:'请润色',text:'```diff\n@@ '+doc.synced+' @@\n-原文\n+润色\n```'})
  assert.deepEqual(doc.state().suggestions.map(item=>item.after),['润色'])
  assert.equal(doc.state().text,'原文')
})

test('unverified or archived sessions cannot create folders or write materials',async t=>{
  const {view,folder,cli,scope,threadId,poll,reply}=await fixture(t)
  const material={name:'记录.txt',create:true}, directories=['目录']
  const {receipt}=cli(['prepare'],{scope,directories,materials:[material]})
  const payload={receipt,directories,materials:[{...material,text:'写入'}]}
  const watch=view.watching.get(threadId)
  const session=view.task.data.sessions.find(item=>item.id===threadId)
  watch.observing=true
  await poll(reply(payload))
  assert.match(view.task.notice,/只读会话/)
  watch.observing=false
  session.archived=true
  await poll(reply(payload))
  for (const name of ['目录','assets']) assert.ok(!fs.existsSync(join(folder,name)))
})

test('malformed or overlong final replies cannot publish any part of a batch',async t=>{
  const {view,folder,cli,scope,poll,reply}=await fixture(t)
  const directories=['资料']
  const {receipt}=cli(['prepare'],{scope,directories})
  const sample=reply({receipt,directories})
  await poll({...sample,text:sample.text.slice(0,-2)})
  assert.match(view.task.notice,/格式/)
  await poll({...reply({}),text:sample.text.replace(receipt,'a'.repeat(2_000_001))})
  assert.match(view.task.notice,/过长/)
  assert.ok(!fs.existsSync(join(folder,'资料')))
})
