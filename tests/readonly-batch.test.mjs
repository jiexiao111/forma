import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {prepareBatch,trialAnswer} from '../scripts/readonly-batch.mjs'
import {Workbench} from '../service/workbench.mjs'

const targets=[{name:'原稿.md'},{name:'子/原稿.md'},{name:'新稿.md',create:true}]
const changes=['改一','改二','新稿'].map((after,i)=>({slot:i+1,before:i===2?'':'原文',after}))

test('only a single final answer for the requested completed test turn can be collected',()=>{
  const id=randomUUID()
  const final={type:'agentMessage',phase:'final_answer',text:'本轮结果'}
  const turn={id,status:'completed',items:[{type:'functionCallOutput',text:'工具输出'},final]}
  assert.deepEqual(trialAnswer([{...turn,id:randomUUID()},turn],id),{id,text:final.text})
  assert.throws(()=>trialAnswer([turn],randomUUID()))
  assert.throws(()=>trialAnswer([{...turn,status:'inProgress'}],id))
  assert.throws(()=>trialAnswer([{...turn,items:[final,final]}],id))
  assert.throws(()=>trialAnswer([{...turn,items:[{...final,phase:'commentary'}]}],id))
})

async function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-readonly-')))
  const bridge={async create(){return randomUUID()},async read(){return {busy:false,turns:[]}},async close(){}}
  const app=new Workbench({home:join(root,'profile'),bridge})
  t.after(async()=>{await app.close(); fs.rmSync(root,{recursive:true,force:true})})
  await app.command({action:'new'})
  const view=app.current,threadId=view.task.data.current,documentId=view.doc.id
  const folder=view.workspace.folder,paths=targets.map(({name})=>join(folder,name))
  fs.mkdirSync(join(folder,'子'))
  for (const file of paths.slice(0,2)) fs.writeFileSync(file,'原文')
  const disk=()=>paths.map(p=>fs.existsSync(p)?fs.readFileSync(p,'utf8'):null)
  const review=()=>app.request(view,'taskreview',{documentId})
  function batch() {
    const plan=prepareBatch(view,targets),id=randomUUID()
    assert.ok(plan.ticket)
    plan.bind(threadId,id)
    const reply={ticket:plan.ticket,changes}
    const collect=(data={},opts={})=>plan.collect({
      threadId,turn:{id,text:JSON.stringify({...reply,...data})},verified:true,...opts
    })
    return {collect,reply}
  }
  return {app,view,folder,threadId,documentId,paths,disk,review,batch}
}

test('one read-only reply stages unopened namesakes and an empty draft without changing selection',async t=>{
  const {app,view,threadId,documentId,disk,batch,review}=await fixture(t)
  const {collect}=batch()
  assert.deepEqual(disk(),['原文','原文',null])
  assert.deepEqual(collect().documents.map(d=>d.added),[1,1,1])
  assert.throws(()=>collect())
  assert.deepEqual(disk(),['原文','原文',''])
  const {documents}=await review()
  assert.equal(documents.length,3)
  assert.ok(documents[0].items[0].batch)
  for (const [i,{name}] of targets.entries()) {
    const {id,items}=documents.find(d=>d.name===name)
    assert.equal(items.length,1)
    assert.equal(items[0].after,changes[i].after)
    assert.equal(items[0].batch,documents[0].items[0].batch)
    assert.equal(app.library.opened.get(id).data.pending[0].author,threadId)
  }
  assert.equal(app.current,view)
  assert.equal(view.doc.id,documentId)
  assert.equal(view.task.data.current,threadId)
})

test('a completed turn can stage an unopened existing document only once',async t=>{
  const {threadId,view,disk,review}=await fixture(t)
  const plan=prepareBatch(view,[targets[1]]),id=randomUUID()
  plan.bind(threadId,id)
  const turn={id,text:JSON.stringify({ticket:plan.ticket,changes:[changes[0]]})}
  const collect=()=>plan.collect({threadId,turn,verified:true})
  assert.equal(collect().documents[0].added,1)
  assert.throws(collect)
  assert.deepEqual(disk(),['原文','原文',null])
  const {documents}=await review()
  assert.deepEqual(documents.map(d=>[d.name,d.items.length]),[['子/原稿.md',1]])
})

test('a stale source or a newly occupied destination blocks the whole read-only batch',async t=>{
  const {batch,paths,disk,review}=await fixture(t)
  const stale=batch()
  fs.writeFileSync(paths[1],'原文和用户增补')
  assert.throws(()=>stale.collect(),/正文已变化/)
  assert.deepEqual(disk(),['原文','原文和用户增补',null])
  const collision=batch()
  fs.writeFileSync(paths[2],'用户新稿')
  assert.throws(()=>collision.collect())
  assert.deepEqual(disk(),['原文','原文和用户增补','用户新稿'])
  assert.deepEqual((await review()).documents,[])
})

test('the experiment cannot create extra folders or write into the material library',async t=>{
  const {view,folder}=await fixture(t)
  fs.mkdirSync(join(folder,'assets'))
  fs.symlinkSync(join(folder,'子'),join(folder,'链接'))
  for (const name of ['待建/空稿.md','../任务外.md','链接/空稿.md','assets/素材.md','代码.js']) {
    assert.throws(()=>prepareBatch(view,[{name,create:true}]))
  }
  assert.equal(fs.existsSync(join(folder,'待建')),false)
  view.task.data.sessions[0].kind='ordinary'
  assert.throws(()=>prepareBatch(view,targets))
})

test('read-only collection rejects wrong sessions, turns, permissions, tickets and altered targets',async t=>{
  const {batch,view,threadId,disk,review}=await fixture(t)
  function reject(data,opts) {
    const {collect}=batch()
    assert.throws(()=>collect(data,opts))
  }
  reject({},{verified:false})
  reject({},{threadId:randomUUID()})
  const {collect,reply}=batch()
  assert.throws(()=>collect({},{turn:{id:randomUUID(),text:JSON.stringify(reply)}}))
  reject({ticket:randomUUID()})
  reject({changes:changes.slice(0,2)})
  for (const extra of [{name:'其他.md'},{slot:1}]) {
    reject({changes:changes.with(2,{...changes[2],...extra})})
  }
  const switched=batch()
  view.task.data.current=randomUUID()
  assert.throws(()=>switched.collect())
  view.task.data.current=threadId
  assert.deepEqual(disk(),['原文','原文',null])
  assert.deepEqual((await review()).documents,[])
})
