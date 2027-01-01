import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {generateEdits} from '../service/regenerate.mjs'
import {indexHeader,indexPath} from '../service/decision-index.mjs'
import {readNamedDocuments} from '../service/agent-documents.mjs'
import { serveAgent } from '../service/agent.mjs'
import { Workbench } from '../service/workbench.mjs'
import { bind } from './folder-actions.mjs'

async function setup(t,{single=false}={}) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-documents-')))
  const home=join(root,'profile'), threadId=randomUUID(), events=[]
  const bridge={
    async rebind(request,commit){ commit() },
    async checkOrdinary(id) { assert.equal(id,threadId) },
    async ordinaryProject() {},
    async create() { return randomUUID() },
    async read() { return {busy:false,turns:[]} },
    async close() {}
  }
  const start=()=>new Workbench({home,bridge,notify:event=>events.push(event)})
  let app=start(), server
  const close=async()=>{ server?.close(); server=undefined; await app.close() }
  t.after(async()=>{ await close(); rmSync(root,{recursive:true,force:true}) })
  const request=(action,body={})=>app.fromThread({action,threadId,...body})
  if (single) {
    // A single file opened without the folder picker has no sibling access.
    const path=join(root,'独立.md')
    writeFileSync(path,'单篇')
    app.library.open({path},threadId)
  } else app.library.newDocument(threadId)
  await request('open')
  const cli=async (args,body)=>{
    if (!server) {
      server=await serveAgent(app,home)
      writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent:server.address()}))
    }
    const env={...process.env,FORMA_HOME:home,CODEX_THREAD_ID:threadId}
    const output=await new Promise((resolve,reject)=>{
      const child=execFile('./bin/forma',args,{env},(error,out)=>error ? reject(error) : resolve(out))
      child.stdin.end(JSON.stringify(body))
    })
    return JSON.parse(output)
  }
  const restart=async()=>{ await close(); app=start(); await request('open'); return app }
  return {app,root,folder:app.current.workspace.folder,events,request,cli,restart}
}

const create=name=>({name,create:true,text:'# '+name+'\n\n正文'})
const edit=({document:name,version,text})=>({name,version,edits:[{before:text,after:'修订稿'}]})
const select=(app,name)=>app.request(app.current,'select',{name,documentId:app.current.doc.id})

async function openInFiles(app,path) {
  const {url}=await app.command({action:'manageFile',file:{path,operation:'open',folder:false}})
  await app.fileSelection.pending
  return app.resolveView(url.split('/').at(-2))
}

const spec={
  feature:'阅读位置',requests:['  保留原来的位置。\n','缩放后也保留。'],constraints:'正文不变。',
  decisions:[
    {id:'restore',title:'恢复位置',choice:'按段落定位',limit:'段落删除后取相邻段落',
      evidence:'临时长文缩放',review:{expected:'回到原段',findings:'未覆盖删除',open:'删除时如何处理？'}},
    {id:'zoom',title:'缩放定位'}
  ]
}

const cases=[
  {action:'滚到末段，关闭后重开。',expected:'仍在末段。'},
  {action:'缩窄窗口。',expected:'首行仍显示原句。'}
]

async function experience(t) {
  const data=await setup(t)
  const {app,request}=data
  const {scope}=await request('documents')
  const input={...spec,cases,decisions:spec.decisions.map(d=>({...d,change:'原来回到开头，现在继续读。'}))}
  await request('batch',{scope,spec:input,documents:[
    {...create('甲.md'),decision:'restore'},{...create('子目录/乙.md'),decision:'zoom'}
  ]})
  const listing=service=>service.request(service.current,'taskreview',{documentId:service.current.doc.id})
  const {documents}=await listing(app)
  const {group}=documents[0].items[0].spec
  const send=(params={},service=app,view=service.current)=>service.pageRequest(view,view.key,'taskfeedback',
    {scope,documentId:view.doc.id,group,index:0,result:'ok',...params})
  return {...data,scope,group,send,listing,documents}
}

test('SPEC feedback follows a single pending batch across decisions, files and restarts without deciding',async t=>{
  const {app,folder,request,scope,send,listing,restart,group,documents}=await experience(t)
  const names=documents.map(d=>d.name)
  const initial=documents[0].items[0].spec
  assert.deepEqual(initial.cases,cases)
  assert.deepEqual(initial.feedback,[null,null])
  const file=await openInFiles(app,app.current.doc.path)
  const adjust={result:'adjust',note:'第一行\n<img src=x> 消失了'}
  assert.deepEqual(await send({index:1,...adjust},app,file),{feedback:[null,adjust]})
  const feedback=[{result:'ok'},adjust]
  assert.deepEqual(await send(),{feedback})
  assert.deepEqual(initial.feedback,[null,null])
  const {documents:read}=await request('read',{scope,names})
  for (const doc of read) {
    assert.equal(doc.text,'')
    assert.equal(doc.specOrigins,undefined)
    assert.deepEqual(doc.pendingEdits[0].spec.feedback,feedback)
    assert.equal(doc.pendingEdits[0].spec.casesStale,undefined)
    assert.equal(readFileSync(join(folder,doc.document),'utf8'),'')
  }
  assert(readNamedDocuments(app.current.workspace,names,randomUUID()).every(d=>!d.pendingEdits.length))
  await request('batch',{scope,spec:{...spec,cases,decisions:[spec.decisions[0]]},
    documents:[{...create('丙.md'),decision:'restore'}]})
  const next=await restart()
  const after=(await listing(next)).documents.flatMap(d=>d.items)
  assert.equal(after.length,3)
  assert.deepEqual(after.find(s=>s.spec.group!==group).spec.feedback,[null,null])
  for (const item of after.filter(s=>s.spec.group===group)) assert.deepEqual(item.spec.feedback,feedback)
  assert.deepEqual(await send({index:1,result:'skip'},next),{feedback:[{result:'ok'},{result:'skip'}]})
  const one=await request('read',{scope,name:names[0]})
  assert.equal(one.pendingEdits[0].spec.casesStale,true)
})

test('SPEC feedback rejects forged results, missing members, stale scopes and changed source text',async t=>{
  const {app,folder,request,scope,group,send,listing,documents}=await experience(t)
  await assert.rejects(request('taskfeedback',{scope,group,index:0,result:'ok'}),/不支持/)
  for (const bad of [{index:-1},{index:2},{index:'0'},{index:0.5},{result:'accept'},{note:'不该有说明'},
    {result:'adjust',note:1},{result:'adjust',note:'\0'},{result:'adjust',note:'\ud800'},
    {result:'adjust',note:'字'.repeat(501)},{scope:'其他任务'},{documentId:'已切换'},{group:'其他批次'}]) {
    await assert.rejects(send(bad))
  }
  const [a,b]=documents
  writeFileSync(join(folder,a.name),'继续写')
  await assert.rejects(send(),{status:409})
  writeFileSync(join(folder,a.name),'')
  assert.deepEqual((await listing(app)).documents.find(d=>d.id===a.id).items[0].spec.feedback,[null,null])
  await app.request(app.current,'taskdecide',{documentId:app.current.doc.id,scope,decision:'reject',
    selection:[{id:b.id,name:b.name,version:b.version,ids:[b.items[0].id]}]})
  const remaining=(await listing(app)).documents[0].items[0].spec
  assert.equal(remaining.stale,undefined)
  assert.equal(remaining.casesStale,true)
  await assert.rejects(send(),{status:409})
})

test('SPEC feedback rolls back every copy of a batch if a later record cannot be saved',async t=>{
  const {app,restart,send,listing,documents}=await experience(t)
  const all=documents.map(d=>app.library.opened.get(d.id))
  const previous=await send({result:'adjust',note:'保留原反馈'})
  // File recency can change traversal order. Fail precisely the second write.
  let writes=0
  for (const doc of all) {
    const persist=doc.persist
    t.mock.method(doc,'persist',function(){
      if (++writes===2) throw Error('模拟存储失败')
      return persist.call(this)
    })
  }
  await assert.rejects(send(),/未保存/)
  assert.equal(writes,3)
  for (const doc of all) assert.deepEqual(doc.data.pending[0].spec.feedback,previous.feedback)
  for (const doc of (await listing(await restart())).documents) {
    assert.deepEqual(doc.items[0].spec.feedback,previous.feedback)
  }
})

test('SPEC resubmission discloses changed constraints and verification gaps, never reuses feedback',async t=>{
  const {request,scope,send,group}=await experience(t)
  await send({result:'adjust',note:'定位错误'})
  const name='甲.md',read=()=>request('read',{scope,name})
  const {version,pendingEdits:[old]}=await read()
  const [decision]=spec.decisions
  const edit={decision:decision.id,pendingId:old.id,before:old.after,after:'按字符恢复'}
  const submit=(constraints,change)=>request('batch',{scope,documents:[{name,version,edits:[edit]}],
    spec:{...spec,cases,constraints,decisions:[{...decision,change,review:{...decision.review,gap:'未试图片'}}]}})
  for (const value of ['只保留文字位置。',undefined]) {
    await assert.rejects(submit(value),/已确认约束有变化/)
    assert.deepEqual((await read()).pendingEdits,[old])
  }
  const change='原来保留段落，现在按字符定位。'
  await submit('只保留文字位置。',change)
  const {pendingEdits:[{spec:fresh}]}=await read()
  assert.notEqual(fresh.group,group)
  assert.equal(fresh.change,change)
  assert.equal(fresh.review.gap,'未试图片')
  assert.deepEqual(fresh.feedback,[null,null])
  await assert.rejects(send(),{status:409})
})

test('SPEC groups span files, retain separate decisions per suggestion and only archive accepted origins',async t=>{
  const {app,folder,request,restart,cli}=await setup(t)
  const {scope}=await request('documents')
  const name='指南.md', other='产品/指南.md'
  writeFileSync(join(folder,name),'甲\n乙')
  const {version}=await request('read',{scope,name})
  await cli(['batch'],{scope,spec,documents:[
    {...create(other),decision:'restore'},
    {name,version,edits:[{before:'甲',after:'甲稿',decision:'restore'},{before:'乙',after:'乙稿',decision:'zoom'}]}
  ]})
  const listing=app=>app.request(app.current,'taskreview',{documentId:app.current.doc.id})
  const {documents}=await listing(app)
  const simple=documents.find(d=>d.name===name)
  const nested=documents.find(d=>d.name===other)
  const [first,second]=simple.items
  assert.deepEqual(first.spec,nested.items[0].spec)
  assert.deepEqual(first.spec.requests,spec.requests)
  assert.deepEqual(first.spec.review,spec.decisions[0].review)
  assert.equal(first.spec.group,second.spec.group)
  assert.equal(second.spec.decision,'zoom')
  assert.equal(second.spec.review,undefined)
  assert.equal(first.spec.stale,undefined)
  assert.deepEqual((await request('read',{scope,names:[name,other]})).documents[0].pendingEdits[0].spec,first.spec)
  assert.equal((await request('read',{scope,name})).pendingEdits[0].spec.incomplete,true)
  await assert.rejects(request('batch',{scope,spec:{...spec,decisions:[spec.decisions[0]]},
    documents:[{name,version,decision:'restore',edits:[{before:'甲\n乙',after:'变更\n乙'}]}]}),/多个待审决策/)
  assert.deepEqual((await listing(app)).documents.find(d=>d.name===name),simple)
  assert.equal(readFileSync(join(folder,name),'utf8'),'甲\n乙')
  const next=await restart()
  const again=(await listing(next)).documents.find(d=>d.name===name)
  assert.deepEqual(again,simple)
  const decide=(decision,id)=>next.request(next.current,'taskdecide',{documentId:next.current.doc.id,scope,decision,
    selection:[{name,version:again.version,id:again.id,ids:[id]}]})
  await decide('reject',second.id)
  assert.equal((await request('read',{scope,name})).specOrigins,undefined)
  await decide('accept',first.id)
  assert.equal(readFileSync(join(folder,name),'utf8'),'甲稿\n乙')
  const {specOrigins}=await request('read',{scope,name})
  assert.equal(specOrigins.length,1)
  assert.deepEqual(specOrigins[0].requests,spec.requests)
  assert(!('author' in specOrigins[0]) && !('scope' in specOrigins[0]))
  assert.equal((await listing(next)).documents[0].items[0].spec.stale,true)
  assert.equal((await request('read',{scope,name:other})).pendingEdits[0].spec.stale,true)
  assert.equal(readFileSync(join(folder,other),'utf8'),'')
})

test('SPEC preflight rejects missing, duplicate, forged and unused metadata without side effects',async t=>{
  const {request,folder}=await setup(t)
  const {scope}=await request('documents')
  const [one,two]=spec.decisions
  const send=(spec,decision='restore')=>request('batch',{scope,spec,documents:[
    {...create('新建/甲.md'),decision},{...create('乙.md'),decision:'zoom'}
  ]})
  for (const bad of [undefined,null,{...spec,group:'forged'},{...spec,requests:[' ']},{...spec,requests:['x'.repeat(16001)]},
    {...spec,cases,feedback:[{result:'ok'},null]},{...spec,cases,caseCount:1},{...spec,cases:[]},
    {...spec,cases:[...cases,...cases]},{...spec,cases:[{...cases[0],expected:' '}]},
    {...spec,cases:[cases[0],{...cases[0],action:' '+cases[0].action}]},
    {...spec,cases:[{...cases[0],action:'x'.repeat(301)}]},
    {...spec,decisions:[{...one,change:' '},two]},{...spec,decisions:[{...one,review:{...one.review,gap:1}},two]},
    {...spec,cases:[{...cases[0],result:'skip'}]},{...spec,cases:[{...cases[1],action:42}]},
    {...spec,decisions:[one,one]},{...spec,decisions:[one,two,{id:'unused',title:'未关联'}]},
    {...spec,decisions:[{...one,review:{passed:true}},two]}]) await assert.rejects(send(bad),/SPEC/)
  await assert.rejects(send(spec,'absent'),/SPEC/)
  assert(!existsSync(join(folder,'新建')))
  assert(!existsSync(join(folder,'乙.md')))
})

test('SPEC continuation preserves quotes, invalidates evidence and does not conflate same-name batches',async t=>{
  const {app,request}=await setup(t)
  const {scope}=await request('documents')
  const short={...spec,decisions:spec.decisions.slice(0,1)}
  const send=(entry,extra=short)=>request('batch',{scope,spec:extra,documents:[{...entry,decision:'restore'}]})
  const name='A.md'
  await send(create(name))
  await send(create('B.md'))
  const {documents}=await app.request(app.current,'taskreview',{documentId:app.current.doc.id})
  assert.notEqual(documents[0].items[0].spec.group,documents[1].items[0].spec.group)
  const read=()=>request('read',{scope,name})
  const {version,pendingEdits:[first]}=await read()
  const change={name,version,edits:[{pendingId:first.id,before:first.after,after:'续改'}]}
  await assert.rejects(send(change,{...short,requests:['替换原话']}),/原始需求/)
  assert.deepEqual((await read()).pendingEdits,[first])
  await request('batch',{scope,documents:[change]})
  const {pendingEdits:[updated]}=await read()
  assert.equal(updated.spec.stale,true)
  assert.deepEqual(updated.spec.requests,spec.requests)
  const requests=[...spec.requests,'再补充一句。']
  await send({name,version,edits:[{pendingId:updated.id,before:'续改',after:'再改'}]},{...short,requests})
  const final=await read()
  assert.equal(final.pendingEdits.length,1)
  assert.deepEqual(final.pendingEdits[0].spec.requests,requests)
  assert.equal(final.pendingEdits[0].spec.stale,undefined)
})

test('SPEC source edits and regeneration invalidate old findings, native navigation restores spec mode',async t=>{
  const {app,request,folder,events}=await setup(t)
  const {scope}=await request('documents'),name='内容.md'
  writeFileSync(join(folder,name),'原文')
  const {version}=await request('read',{scope,name})
  await request('batch',{scope,spec:{...spec,decisions:[spec.decisions[0]]},
    documents:[{name,version,decision:'restore',edits:[{before:'原文',after:'新稿'}]}]})
  writeFileSync(join(folder,name),'自己写的')
  const file=await openInFiles(app,app.current.doc.path)
  const documentId=file.doc.id
  const list=async()=>(await app.request(file,'taskreview',{documentId})).documents[0]
  const doc=await list(),suggestionId=doc.items[0].id
  assert.equal(doc.items[0].spec.stale,true)
  app.bridge.regenerate=async()=>[{id:suggestionId,before:'自己写的',after:'合并稿'}]
  const target={documentId,scope,name,id:doc.id,version:doc.version}
  await app.request(file,'regenerate',{...target,ids:[suggestionId]})
  const {items:[fresh]}=await list()
  assert.notEqual(fresh.id,suggestionId)
  assert.equal(fresh.spec.stale,true)
  assert.deepEqual(fresh.spec.requests,spec.requests)
  await app.request(file,'taskopen',{...target,suggestionId:fresh.id,panel:{mode:'spec'}})
  const {panel}=JSON.parse(events.at(-1).reviewState)
  assert.equal(panel.mode,'spec')
  assert.equal(readFileSync(join(folder,name),'utf8'),'自己写的')
})

test('Files reviews only the selected task, with the same groups, counts, and decisions as the sidebar', async t=>{
  const {app,folder,request}=await setup(t)
  const {scope}=await request('documents')
  await request('batch',{scope,documents:[create('第一篇.md'),create('材料/第二篇.md')]})
  const file=await openInFiles(app,app.current.doc.path)
  const documentId=file.doc.id
  const list=()=>app.pageRequest(file,file.key,'taskreview',{documentId})
  assert.equal(app.state(file).suggestions.length,0)
  assert.equal(app.state(file).taskPendingCount,2)
  const batch=await list()
  const byName=result=>({...result,documents:result.documents.toSorted((a,b)=>a.name.localeCompare(b.name))})
  assert.deepEqual(byName(batch),byName(await app.request(app.current,'taskreview',{documentId})))
  const selection=batch.documents.map(({name,version,id,items})=>({name,version,id,ids:items.map(s=>s.id)}))
  const apply=(scope,decision)=>app.pageRequest(file,file.key,'taskdecide',{documentId,scope,selection,decision})
  await assert.rejects(apply('stale','reject'),{status:409})
  writeFileSync(join(folder,'第一篇.md'),'手写')
  await assert.rejects(apply(scope,'accept'),{status:409})
  assert.equal(readFileSync(join(folder,'材料/第二篇.md'),'utf8'),'')
  const changed=await list()
  for (const d of changed.documents) selection.find(s=>s.id===d.id).version=d.version
  assert.deepEqual(await apply(scope,'accept'),{processed:1,skipped:1,failed:[]})
  assert.equal(readFileSync(join(folder,'第一篇.md'),'utf8'),'手写')
  assert.equal(readFileSync(join(folder,'材料/第二篇.md'),'utf8'),create('材料/第二篇.md').text)
  assert.equal(app.state(file).taskPendingCount,1)
  assert.equal(app.current.doc.id,documentId)
  const second=await openInFiles(app,join(folder,'第一篇.md'))
  assert.equal(app.state(file).taskPendingCount,undefined)
  await assert.rejects(list(),{status:403})
  await assert.rejects(apply(scope,'reject'),{status:403})
  assert.equal(app.state(second).suggestions.length,1)
  const remaining=selection.filter(s=>s.id===second.doc.id)
  const result=await app.request(second,'taskdecide',{documentId:second.doc.id,scope,selection:remaining,decision:'reject'})
  assert.equal(result.processed,1)
  assert.equal(app.state(second).taskPendingCount,0)
  assert.equal(readFileSync(second.doc.path,'utf8'),'手写')
})

test('taskopen checks scope, membership, version and pending ID before selecting a nested file',async t=>{
  const {app,request}=await setup(t)
  const {scope}=await request('documents')
  await request('batch',{scope,documents:[create('甲/介绍.md'),create('乙/介绍.md')]})
  const view=app.current, documentId=view.doc.id
  const {documents}=await app.request(view,'taskreview',{documentId})
  const {id,name,version,items}=documents.find(d=>d.name==='乙/介绍.md')
  const target={documentId,scope,id,name,version,suggestionId:items[0].id}
  const open=override=>app.request(view,'taskopen',{...target,...override})
  for (const field of Object.keys(target)) {
    await assert.rejects(open({[field]:'stale'}),{status:409})
    assert.equal(view.doc.id,documentId)
  }
  await assert.rejects(open({name:'甲/介绍.md'}),{status:409})
  const state=await open()
  assert.equal(state.id,id)
  assert.equal(view.doc.id,id)
  assert.equal(state.text,'')
  assert.deepEqual(state.suggestions.map(s=>s.id),[target.suggestionId])
  assert.equal(state.taskPendingCount,2)
  assert.equal((await open({documentId:id})).id,id)
  await app.request(view,'decide',{documentId:id,version,decision:'reject',ids:[target.suggestionId]})
  await assert.rejects(open({documentId:id}),{status:409})
})

test('Files hands a verified review to the catalog without repointing the source URL',async t=>{
  const {app,folder,request,events}=await setup(t)
  const {scope}=await request('documents')
  await request('batch',{scope,documents:[create('材料/稿.md')]})
  const file=await openInFiles(app,app.current.doc.path)
  const documentId=file.doc.id
  const {documents:[{id,name,version,items}]}=await app.request(file,'taskreview',{documentId})
  const suggestionId=items[0].id
  const panel={scope,mode:'batch',expanded:['batch:x'],picked:[suggestionId],scroll:120}
  const body={documentId,id,scope,name,version,suggestionId,panel:{...panel,text:'private'}}
  const response=await app.pageRequest(file,file.key,'taskopen',body)
  assert.deepEqual(response,{native:true})
  const event=events.at(-1)
  assert.equal(event.event,'reviewFile')
  assert.equal(event.docId,documentId)
  assert.equal(event.reviewID,id)
  assert.equal(event.path,join(folder,name))
  assert.deepEqual(JSON.parse(event.reviewState),{id,suggestionId,panel})
  assert.equal(file.doc.id,documentId)
  const open=docId=>app.command({action:'manageFile',file:{operation:'open',folder:false,path:event.path,docId}})
  await assert.rejects(open(documentId),{status:409})
  assert.equal((await open(id)).docId,id)
  await app.fileSelection.pending
  await assert.rejects(app.request(file,'taskopen',body),{status:403})
})

test('Files never promotes a single file to task-wide review',async t=>{
  const {app}=await setup(t,{single:true})
  const file=await openInFiles(app,app.current.doc.path)
  assert.equal(app.state(file).taskPendingCount,undefined)
  for (const op of ['taskreview','taskdecide','taskfeedback','taskopen']) {
    await assert.rejects(app.request(file,op,{documentId:file.doc.id}),{status:403})
  }
})

test('Files rechecks selection after regenerating a conflict in another document',async t=>{
  const {app,doc,ids,file}=await conflictFixture(t)
  const page=await openInFiles(app,app.current.doc.path)
  const documentId=page.doc.id
  const {scope}=await app.request(page,'taskreview',{documentId})
  const retry=id=>app.request(page,'regenerate',{scope,documentId,id:doc.id,name:doc.name,version:doc.version,ids:[id]})
  app.bridge.regenerate=async()=>[{id:ids[0],before:'一',after:'一稿'}]
  assert.deepEqual(await retry(ids[0]),{processed:1,retained:0})
  const job=Promise.withResolvers()
  app.bridge.regenerate=()=>job.promise
  const pending=retry(ids[1])
  await openInFiles(app,file)
  job.resolve([{id:ids[1],before:'二',after:'二稿'}])
  await assert.rejects(pending,{status:409})
  assert.equal(readFileSync(file,'utf8'),'一\n二\n丙')
  assert(app.current.doc.state().suggestions.some(s=>s.id===ids[1]))
})

test('reviewing, retrying and declining a sibling leave Recents untouched until a verified jump',async t=>{
  const {app,request,folder}=await setup(t)
  const {scope}=await request('documents')
  const name='子目录/冲突.md',file=join(folder,name)
  await request('batch',{scope,documents:[create(name)]})
  writeFileSync(file,'手写')
  const view=app.current,documentId=view.doc.id
  const page=await openInFiles(app,view.doc.path)
  const index=()=>statSync(app.library.indexPath,{bigint:true}).ino
  const initial=index()
  const passive=()=>{
    assert.equal(app.list().recent[0].id,documentId)
    assert.equal(view.doc.id,documentId)
    assert.equal(index(),initial)
  }
  const list=async v=>(await app.pageRequest(v,v.key,'taskreview',{documentId})).documents[0]
  const sibling=await list(page)
  passive()
  assert.deepEqual(await list(view),sibling)
  const {id,version}=sibling, suggestionId=sibling.items[0].id
  const target={documentId,scope,name,id,version}
  await assert.rejects(app.request(view,'taskopen',{...target,suggestionId:'stale'}),{status:409})
  passive()
  app.bridge.regenerate=async()=>[{id:suggestionId,before:'手写',after:'保留手写'}]
  await app.request(page,'regenerate',{...target,ids:[suggestionId]})
  passive()
  const [fresh]=(await list(view)).items
  const selection=[{name,id,version,ids:[fresh.id]}]
  await app.request(view,'taskdecide',{documentId,scope,selection,decision:'reject'})
  passive()
  const draft=await request('read',{scope,name})
  await request('batch',{scope,documents:[edit(draft)]})
  const [next]=(await list(view)).items
  await app.request(view,'taskopen',{...target,suggestionId:next.id})
  assert.equal(app.list().recent[0].id,id)
  assert.equal(view.doc.id,id)
  assert.equal(readFileSync(file,'utf8'),'手写')
})

test('one CLI batch stages eight independent drafts without moving the sidebar, even after restart',async t=>{
  const {app,folder,events,cli,restart}=await setup(t)
  const view=app.current, original=view.doc
  const copy=()=>readFileSync(join(view.task.cwd,'current.md'),'utf8')
  const before=copy()
  const {bound,scope}=await cli(['documents'])
  assert.equal(bound,true)
  assert.ok(scope)
  const documents=['简历.md','自我介绍.md',...Array.from({length:6},(_,i)=>'项目 '+(i+1)+'.md')].map(create)
  const result=await cli(['batch'],{scope,documents})
  assert.equal(result.documents.length,8)
  for (const {name} of documents) {
    const item=result.documents.find(d=>d.document===name)
    assert.ok(item?.created && item.version)
    assert.equal(item.added,1)
    assert.equal(item.pending,1)
    assert.equal(readFileSync(join(folder,name),'utf8'),'')
  }
  const file=await cli(['read','--scope',scope,documents[0].name])
  assert.equal(file.document,documents[0].name)
  assert.equal(file.text,'')
  assert.equal(file.version,result.documents.find(d=>d.document===file.document).version)
  assert.equal(file.scope,scope)
  const pair=await cli(['read','--scope',scope,documents[1].name,documents[0].name])
  assert.deepEqual(pair.documents.map(d=>[d.document,d.version,d.text]),
    result.documents.slice(0,2).reverse().map(d=>[d.document,d.version,'']))
  await assert.rejects(cli(['read','--scope',randomUUID(),documents[0].name]))
  assert.equal(events.filter(e=>e.event==='openWorkbench').length,1)
  assert.equal(app.current.doc,original)
  assert.equal(copy(),before)
  assert(!JSON.stringify(result).includes(view.key))
  const next=await restart()
  assert.equal(next.current.doc.id,original.id)
  const list=await next.request(next.current,'documents',{})
  assert.equal(list.documents.filter(d=>d.pending===1).length,8)
  for (const {name,text} of documents) {
    const state=await select(next,name)
    assert.equal(state.text,'')
    assert.deepEqual(state.suggestions.map(s=>s.after),[text])
  }
})

test('a named edit can share a batch with a new draft and writes only on review',async t=>{
  const {app,folder,request}=await setup(t)
  const file=join(folder,'旧文.md')
  writeFileSync(file,'保存的正文')
  const current=app.current.doc
  const {scope}=await request('documents')
  const source=await request('read',{scope,name:'旧文.md'})
  assert.equal(source.text,'保存的正文')
  const result=await request('batch',{scope:source.scope,documents:[edit(source),create('新文.md')]})
  assert.equal(result.documents.find(d=>d.document==='旧文.md').created,false)
  assert.equal(app.current.doc,current)
  assert.equal(app.state(app.current).suggestions.length,0)
  assert.equal(readFileSync(file,'utf8'),source.text)
  assert.equal((await request('read',{scope,name:'旧文.md'})).text,source.text)
  const state=await select(app,'旧文.md')
  assert.deepEqual(state.suggestions.map(s=>s.after),['修订稿'])
  await app.request(app.current,'decide',{documentId:state.id,version:state.version,
    decision:'accept',ids:[state.suggestions[0].id]})
  assert.equal(readFileSync(file,'utf8'),'修订稿')
  assert.equal(readFileSync(join(folder,'新文.md'),'utf8'),'')
})

test('invalid entries fail preflight before creating files or queuing any edits',async t=>{
  const {app,root,folder,request}=await setup(t)
  const current=await request('read'), {scope}=await request('documents')
  const other=join(folder,'已有.md')
  writeFileSync(other,'原文')
  const stale=await request('read',{scope,name:'已有.md'})
  writeFileSync(other,'外部修改')
  const outside=join(root,'外部.md')
  writeFileSync(outside,'不可读取')
  symlinkSync(outside,join(folder,'软链接.md'))
  linkSync(outside,join(folder,'硬链接.md'))
  const names=readdirSync(folder).sort()
  for (const name of ['../外部.md',outside,'软链接.md','硬链接.md']) {
    await assert.rejects(request('read',{scope,name}))
  }
  const fresh=create('不应创建.md')
  const latest=await request('read',{scope,name:'已有.md'})
  for (const bad of [fresh,create('已有.md'),create('../越界.md'),create('子目录/../新.md'),
    create('.隐藏.md'),{...fresh,name:'无效.md',text:'\0'},edit(stale),
    {...edit(latest),edits:[{before:'不存在的原文',after:'修改'}]},
    {...edit(stale),version:current.version},null]) {
    await assert.rejects(request('batch',{scope,documents:[fresh,edit(current),bad]}))
    assert.deepEqual(readdirSync(folder).sort(),names)
    assert.equal(app.state(app.current).suggestions.length,0)
  }
  assert.equal(readFileSync(other,'utf8'),'外部修改')
  assert.equal(readFileSync(outside,'utf8'),'不可读取')
  assert(!existsSync(join(folder,'..','越界.md')))
})

test('named reads require the exact task and clean up unpublished records on failure',async t=>{
  const {app,request,folder}=await setup(t)
  const {scope}=await request('documents')
  const name='已有.md'
  writeFileSync(join(folder,name),'本任务')
  const files=()=>['Records','Sessions'].map(dir=>readdirSync(join(app.library.home,dir)).sort())
  const before=files(), ids=[...app.library.opened.keys()]
  for (const body of [{name},{names:[name],scope:randomUUID()},{names:[],scope},
    {names:[name,name],scope},{names:[name,'不存在.md'],scope}]) {
    await assert.rejects(request('read',body))
    assert.deepEqual(files(),before)
    assert.deepEqual([...app.library.opened.keys()],ids)
  }
  t.mock.method(app.library,'select',()=>{ throw new Error('测试写入失败') },{times:1})
  await assert.rejects(request('read',{scope,name}),/测试写入失败/)
  assert.deepEqual(files(),before)
  assert.deepEqual([...app.library.opened.keys()],ids)
  assert.equal((await request('read',{scope,name})).text,'本任务')
})

test('a failed index write rolls back only this batch and preserves external edits',async t=>{
  const {app,request,folder,restart}=await setup(t)
  const current=await request('read')
  await request('suggest',{version:current.version,edits:[{before:'',after:'上次建议'}]})
  const changed=join(folder,'被编辑.md')
  t.mock.method(app.library,'select',()=>{
    writeFileSync(changed,'外部输入')
    throw new Error('索引写入失败')
  },{times:1})
  const documents=[edit(current),create('占位.md'),create('被编辑.md')]
  await assert.rejects(request('batch',{scope:current.scope,documents}),/索引写入失败/)
  assert(!existsSync(join(folder,'占位.md')))
  assert.equal(readFileSync(changed,'utf8'),'外部输入')
  const next=await restart()
  assert.deepEqual(next.state(next.current).suggestions.map(s=>s.after),['上次建议'])
  assert.equal((await request('read',{scope:current.scope,name:'被编辑.md'})).text,'外部输入')
})

test('a real rebind to a folder with the same filenames invalidates outstanding requests',async t=>{
  const {app,request,root,folder}=await setup(t)
  const original=await request('read')
  const next=join(root,'其他任务')
  mkdirSync(next)
  writeFileSync(join(next,original.document),'另一个任务的正文')
  await bind(app,next)
  const {scope}=original
  assert.notEqual((await request('documents')).scope,scope)
  await assert.rejects(request('read',{scope,names:[original.document]}),{status:409})
  await assert.rejects(request('batch',{scope,documents:[create('新稿.md')]}),{status:409})
  await assert.rejects(request('material',{scope,...create('参考.md')}),{status:409})
  assert.equal(readFileSync(join(folder,original.document),'utf8'),'')
  assert.equal(readFileSync(join(next,original.document),'utf8'),'另一个任务的正文')
  assert(!existsSync(join(next,'新稿.md')))
  assert(!existsSync(join(next,'assets')))
})

test('single-file, stale folder and read-only sessions cannot gain access through batch operations',async t=>{
  const {app,root,request}=await setup(t,{single:true})
  writeFileSync(join(root,'邻居.md'),'另一篇')
  const one=await request('documents')
  assert.equal(one.bound,false)
  assert.deepEqual(one.documents.map(d=>d.name),['独立.md'])
  await assert.rejects(request('read',{name:'邻居.md'}))
  const documents=[create('新稿.md')]
  await assert.rejects(request('batch',{scope:one.scope,documents}))
  await bind(app,root)
  const {scope}=await request('documents')
  await assert.rejects(request('batch',{documents}))
  await assert.rejects(request('batch',{scope:one.scope,documents}))
  await app.request(app.current,'session',{action:'new'})
  const threadId=app.current.task.data.current
  await assert.rejects(request('batch',{scope,documents}),{status:409})
  await assert.rejects(request('batch',{threadId,scope,documents}),{status:403})
  await assert.rejects(request('read',{threadId,name:'邻居.md'}),{status:403})
  assert(!existsSync(join(root,'新稿.md')))
})

test('a managed single file grants current text but never the parent folder or task materials',async t=>{
  const {app,root,request}=await setup(t,{single:true})
  writeFileSync(join(root,'相邻.md'),'其他文件')
  await app.request(app.current,'session',{action:'new'})
  const threadId=app.current.task.data.current
  const list=await request('documents',{threadId})
  assert.equal(list.bound,false)
  assert.equal(list.scope,null)
  assert.deepEqual(list.documents.map(d=>d.name),['独立.md'])
  assert.equal((await request('read',{threadId})).text,'单篇')
  await assert.rejects(request('read',{threadId,scope:null,names:['相邻.md']}),{status:403})
  await assert.rejects(request('documents',{threadId,directory:'目录'}),{status:403})
  await assert.rejects(request('materials',{threadId}),{status:403})
})

test('CLI creates, reads and updates a scoped text material independently of document review',async t=>{
  const {app,folder,cli}=await setup(t)
  const name='共用素材.md', initial='第一版', text='第二版'
  const {scope,materials}=await cli(['materials'])
  assert.ok(scope)
  assert.deepEqual(materials,[])
  const send=body=>cli(['material'],{scope,name,...body})
  const created=await send({create:true,text:initial})
  assert.equal(created.created,true)
  assert.deepEqual((await cli(['materials'])).materials,[{name,relativePath:'assets/'+name,kind:'text',size:Buffer.byteLength(initial)}])
  const file=await send({})
  assert.equal(file.text,initial)
  assert.equal(file.scope,scope)
  assert.equal(file.version,created.version)
  await assert.rejects(send({scope:randomUUID(),version:file.version,text}))
  const updated=await send({version:file.version,text})
  assert.equal(updated.created,false)
  assert.notEqual(updated.version,file.version)
  await assert.rejects(send({version:file.version,text:'过期覆盖'}))
  assert.equal(readFileSync(join(folder,'assets',name),'utf8'),text)
  assert.equal(app.state(app.current).suggestions.length,0)
  assert.equal(readFileSync(app.current.doc.path,'utf8'),'')
})

test('ordinary and managed chats can consult the same task documents, text, images and legacy attachments',async t=>{
  const {app,folder,request}=await setup(t)
  mkdirSync(join(folder,'资料'))
  mkdirSync(join(folder,'assets'))
  mkdirSync(join(folder,'旧.assets'))
  const names=['提纲.md','资料/提纲.md']
  for (const name of names) writeFileSync(join(folder,name),name)
  writeFileSync(join(folder,'assets','xx.md'),'资料')
  writeFileSync(join(folder,'assets','表.csv'),'一,二')
  writeFileSync(join(folder,'assets','图.png'),Buffer.from('89504e470d0a1a0a','hex'))
  writeFileSync(join(folder,'旧.assets','xx.md'),'历史')
  const sample=async params=>{
    const {scope,directories}=await request('documents',params)
    const {documents}=await request('read',{...params,scope,names})
    const {materials}=await request('materials',params)
    await assert.rejects(request('material',{...params,scope,name:'xx.md'}),{status:409})
    const values=[]
    for (const {relativePath:name} of materials) {
      const {text,path,kind}=await request('material',{...params,scope,name})
      values.push({name,text,path,kind})
    }
    return {scope,directories,texts:documents.map(d=>d.text),materials,values}
  }
  const ordinary=await sample({})
  assert.deepEqual(ordinary.texts,names)
  assert.equal(ordinary.values.length,4)
  assert.equal(ordinary.values.find(d=>d.name==='assets/xx.md').text,'资料')
  assert.equal(ordinary.values.find(d=>d.name==='旧.assets/xx.md').text,'历史')
  await app.request(app.current,'session',{action:'new'})
  assert.deepEqual(await sample({threadId:app.current.task.data.current}),ordinary)
})

test('CLI addresses nested siblings by full task path and queues independent reviews across restart',async t=>{
  const {app,folder,cli,restart,request}=await setup(t)
  const active=app.current.doc.id
  const {scope}=await cli(['documents'])
  const a='说明/产品/README.md', b='说明/架构/README.md'
  const made=await cli(['batch'],{scope,directories:['说明/产品']})
  assert.deepEqual(made.directories,['说明','说明/产品'])
  writeFileSync(join(folder,a),'产品旧稿')
  const source=await cli(['read','--scope',scope,a])
  assert.equal(source.document,a)
  const result=await cli(['batch'],{scope,documents:[edit(source),create(b)]})
  assert.deepEqual(result.documents.map(d=>[d.document,d.pending]),[[a,1],[b,1]])
  const pair=await cli(['read','--scope',scope,b,a])
  assert.deepEqual(pair.documents.map(d=>[d.document,d.text]),[[b,''],[a,'产品旧稿']])
  const list=await cli(['documents','--scope',scope,'说明/架构'])
  assert.deepEqual(list.documents,[{name:b,current:false,pending:1}])
  await assert.rejects(cli(['documents','--scope',randomUUID(),'说明']))
  assert.equal(app.current.doc.id,active)
  const next=await restart()
  assert.equal(next.current.doc.id,active)
  assert.equal((await request('documents',{scope,directory:'说明/产品'})).documents[0].pending,1)
  assert.equal(readFileSync(join(folder,b),'utf8'),'')
  assert.equal(readFileSync(join(folder,a),'utf8'),'产品旧稿')
})

test('nested batches reject unsafe parents and roll back only new empty paths',async t=>{
  const {app,folder,root,request}=await setup(t)
  const {scope}=await request('documents')
  mkdirSync(join(folder,'已有'))
  symlinkSync(root,join(folder,'外部'))
  for (const dir of ['','/tmp','a//b','a/../b','a/.git','a/assets','a/x.assets','node_modules','外部','a\\b']) {
    await assert.rejects(request('batch',{scope,directories:[dir]}))
    await assert.rejects(request('batch',{scope,documents:[create(dir+'/新.md')]}))
    await assert.rejects(request('documents',{scope,directory:dir}))
  }
  assert(!existsSync(join(root,'新.md')))
  assert(!existsSync(join(folder,'a')))
  t.mock.method(app.library,'select',()=>{throw new Error('索引失败')},{times:1})
  await assert.rejects(request('batch',{scope,documents:[create('已有/新增/深层/文件.md')]}),/索引失败/)
  assert.deepEqual(readdirSync(join(folder,'已有')),[])
})

test('task review groups a submission, preserves conflicts and rechecks membership and versions',async t=>{
  const {app,folder,request,restart}=await setup(t)
  const {scope}=await request('documents')
  const documentId=app.current.doc.id
  await request('batch',{scope,documents:[create('一/稿.md'),create('二/稿.md'),create('三/稿.md')]})
  await request('batch',{scope,documents:[create('四/稿.md')]})
  assert.equal(app.state(app.current).taskPendingCount,4)
  const next=await restart()
  assert.equal(next.state(next.current).taskPendingCount,4)
  const review=()=>next.request(next.current,'taskreview',{documentId})
  const decide=(selection,decision='accept')=>next.request(next.current,'taskdecide',{scope,documentId,decision,selection})
  const select=({id,version,name,items})=>({id,name,version,ids:items.map(s=>s.id)})
  const library=next.current.workspace.library
  const count=library.pendingCount
  library.pendingCount=()=>{throw new Error('unreadable')}
  try {
    assert.equal(next.state(next.current).taskPendingCount,null)
    assert((await review()).unavailable.length>0)
  } finally { library.pendingCount=count }
  const before=await review()
  const group=before.documents.filter(d=>!d.name.startsWith('四'))
  assert.equal(group.length,3)
  assert.equal(new Set(group.map(d=>d.items[0].batch)).size,1)
  assert.equal(new Set(before.documents.map(d=>d.items[0].batch)).size,2)
  await assert.rejects(decide([{...select(group[0]),id:'invalid'}]))
  writeFileSync(join(folder,'一/稿.md'),'手写')
  await assert.rejects(decide(group.map(select)))
  assert.equal(readFileSync(join(folder,'二/稿.md'),'utf8'),'')
  const updated=await review()
  const result=await decide(updated.documents.filter(d=>!d.name.startsWith('四')).map(select))
  assert.deepEqual(result,{processed:2,skipped:1,failed:[]})
  assert.equal(next.state(next.current).taskPendingCount,2)
  assert.equal(readFileSync(join(folder,'二/稿.md'),'utf8'),create('二/稿.md').text)
  assert.deepEqual(await decide((await review()).documents.map(select),'reject'),{processed:2,skipped:0,failed:[]})
  assert.deepEqual((await review()).documents,[])
  assert.equal(next.state(next.current).taskPendingCount,0)
  assert.equal(readFileSync(join(folder,'一/稿.md'),'utf8'),'手写')
  assert.equal(next.current.doc.id,documentId)
})

test('task review accepts and rejects only selected suggestions within one document',async t=>{
  const {app,folder,request}=await setup(t)
  const {scope}=await request('documents')
  const documentId=app.current.doc.id,name='草稿.md',file=join(folder,name)
  writeFileSync(file,'甲\n乙\n丙')
  const {version}=await request('read',{scope,name})
  const edits=['甲','乙','丙'].map(before=>({before,after:before+'稿'}))
  await request('batch',{scope,documents:[{name,version,edits}]})
  const review=async()=>(await app.request(app.current,'taskreview',{documentId})).documents[0]
  async function decide(decision,before) {
    const doc=await review()
    const ids=doc.items.filter(s=>s.before===before).map(s=>s.id)
    const selection=[{id:doc.id,name,version:doc.version,ids}]
    const result=await app.request(app.current,'taskdecide',{scope,documentId,decision,selection})
    assert.deepEqual(result,{processed:1,skipped:0,failed:[]})
  }
  await decide('accept','乙')
  assert.equal(readFileSync(file,'utf8'),'甲\n乙稿\n丙')
  assert.deepEqual((await review()).items.map(s=>s.before),['甲','丙'])
  await decide('reject','甲')
  assert.equal(readFileSync(file,'utf8'),'甲\n乙稿\n丙')
  assert.deepEqual((await review()).items.map(s=>s.before),['丙'])
})

test('overlapping alternatives stay pending while a disjoint selection can proceed',async t=>{
  const {app,folder,request}=await setup(t)
  const {scope}=await request('documents')
  const name='对照.md'
  writeFileSync(join(folder,name),'甲乙丙')
  const {version}=await request('read',{scope,name})
  for (const before of ['甲乙','乙','丙']) {
    await request('batch',{scope,documents:[{name,version,edits:[{before,after:'新'}]}]})
  }
  const documentId=app.current.doc.id
  assert.equal(app.state(app.current).taskPendingCount,3)
  const {documents:[doc]}=await app.request(app.current,'taskreview',{documentId})
  const selection=[{name,id:doc.id,version:doc.version,ids:doc.items.map(s=>s.id)}]
  const apply=scope=>app.request(app.current,'taskdecide',{scope,documentId,selection,decision:'accept'})
  await assert.rejects(apply('stale'))
  assert.deepEqual(await apply(scope),{processed:1,skipped:2,failed:[]})
  assert.equal(readFileSync(join(folder,name),'utf8'),'甲乙新')
})

test('interrupted batch acceptance recovers only the recorded IDs without applying an insertion twice',async t=>{
  const {app,folder,request,restart}=await setup(t)
  const {scope}=await request('documents'),name='插入.md',file=join(folder,name)
  const before='\uFEFF甲\r\n手写\r\n乙',after='\uFEFF甲\r\n补充\r\n手写\r\n乙'
  writeFileSync(file,before)
  const index=join(folder,indexPath),summary='接受前保留用户写作位置'
  mkdirSync(dirname(index),{recursive:true})
  writeFileSync(index,indexHeader+'\n')
  const {version}=await request('read',{scope,name})
  const reviewed={...spec,decisions:[{...spec.decisions[0],review:{expected:'回原位',findings:'已核对'},
    index:{summary,source:name}},spec.decisions[1]]}
  await request('batch',{scope,spec:reviewed,documents:[
    {name,version,edits:[{before:'甲',after:'甲\n补充',decision:'restore'},{before:'乙',after:'乙稿',decision:'zoom'}]},
    {...create('独立.md'),decision:'restore'}
  ]})
  const review=async service=>(await service.request(service.current,'taskreview',{documentId:service.current.doc.id})).documents
  const docs=await review(app),original=docs.find(d=>d.name===name),doc=app.library.opened.get(original.id)
  const persist=doc.persist.bind(doc)
  t.mock.method(doc,'persist',()=>{
    if (readFileSync(file,'utf8')===after && !doc.data.pending.some(p=>p.id===original.items[0].id)) {
      throw Error('正文替换后中断')
    }
    persist()
  })
  const apply=(service,docs)=>service.request(service.current,'taskdecide',{scope,decision:'accept',
    documentId:service.current.doc.id,selection:docs.map(({name,id,version,items})=>({name,id,version,ids:[items[0].id]}))})
  const result=await apply(app,docs)
  assert.equal(result.processed,1)
  assert.deepEqual(result.failed,[name])
  assert.match(result.warning,/正文已写入.*刷新/)
  assert.equal(readFileSync(join(folder,'独立.md'),'utf8'),create('独立.md').text)
  assert.equal(readFileSync(file,'utf8'),after)
  const written=statSync(file,{bigint:true})
  const next=await restart(),remaining=await review(next)
  assert.deepEqual(remaining.map(d=>d.items.map(s=>s.id)),[[original.items[1].id]])
  assert.equal(statSync(file,{bigint:true}).ino,written.ino)
  const current=await request('read',{scope,name})
  assert.deepEqual(current.specOrigins[0].acceptedIds,[original.items[0].id])
  assert.equal(current.pendingEdits[0].id,original.items[1].id)
  assert.equal(readFileSync(index,'utf8'),indexHeader+'\n')
  await apply(next,remaining)
  assert.equal(readFileSync(file,'utf8'),after+'稿')
  assert.equal(readFileSync(index,'utf8').split(summary).length,2)
  assert.deepEqual(await review(await restart()),[])
})

for (const order of [
  ['甲乙','乙丙','丙丁'], ['丙丁','乙丙','甲乙'],
  ['乙丙','甲乙','丙丁'], ['甲乙','丙丁','乙丙']
]) test('batch review skips both ends and retries only the failed document: '+order.join(' → '),async t=>{
  const {app,folder,request}=await setup(t)
  const {scope}=await request('documents')
  const documentId=app.current.doc.id
  const name='链.md', file=join(folder,name), blocked=join(folder,'只读.md')
  writeFileSync(file,'甲乙丙丁戊己')
  const {version}=await request('read',{scope,name})
  for (const before of [...order,'己']) {
    await request('batch',{scope,documents:[{name,version,edits:[{before,after:'新'}]}]})
  }
  await request('batch',{scope,documents:[create('只读.md')]})
  const review=async()=> (await app.request(app.current,'taskreview',{documentId})).documents
  const apply=docs=>app.request(app.current,'taskdecide',{scope,documentId,decision:'accept',
    selection:docs.map(({name,id,version,items})=>({name,id,version,ids:items.map(s=>s.id)}))})
  const docs=await review()
  const chain=docs.find(d=>d.name===name).items
  chmodSync(blocked,0o444)
  try {
    assert.deepEqual(await apply(docs),{processed:1,skipped:3,failed:['只读.md']})
  } finally { chmodSync(blocked,0o600) }
  assert.equal(readFileSync(file,'utf8'),'甲乙丙丁戊新')
  const pending=await review()
  assert.deepEqual(pending.find(d=>d.name===name).items.map(s=>s.id),chain.slice(0,3).map(s=>s.id))
  assert.deepEqual(await apply(pending.filter(d=>d.name==='只读.md')),{processed:1,skipped:0,failed:[]})
  assert.equal(readFileSync(blocked,'utf8'),create('只读.md').text)
})

async function conflictFixture(t) {
  const {app,folder,request,restart}=await setup(t)
  const file=join(folder,'冲突.md')
  writeFileSync(file,'甲\n乙\n丙')
  const {scope}=await request('documents')
  const {version}=await request('read',{scope,name:'冲突.md'})
  await request('batch',{scope,documents:[{name:'冲突.md',version,edits:['甲','乙','丙'].map(before=>({before,after:before+'稿'}))}]})
  writeFileSync(file,'一\n二\n丙')
  const documentId=app.current.doc.id
  const review=async app=>(await app.request(app.current,'taskreview',{documentId})).documents[0]
  const doc=await review(app)
  const ids=doc.items.filter(s=>s.conflict).map(s=>s.id)
  assert.equal(ids.length,2)
  const retry=(list=ids)=>app.request(app.current,'regenerate',{scope,documentId,id:doc.id,name:doc.name,version:doc.version,ids:list})
  return {app,file,review,restart,doc,ids,retry}
}

test('regenerate replaces only successful conflicts atomically and leaves the original file untouched',async t=>{
  const {app,file,review,restart,doc,ids,retry}=await conflictFixture(t)
  app.bridge.regenerate=async input=>{
    assert.equal(input.text,'一\n二\n丙')
    assert.deepEqual(input.conflicts.map(c=>c.id),ids)
    return [{id:ids[0],before:'一',after:'一稿'},{id:ids[1],before:'不存在',after:'二稿'}]
  }
  await assert.rejects(retry([doc.items[2].id]))
  assert.deepEqual(await retry(),{processed:1,retained:1})
  const next=await restart()
  const saved=await review(next)
  assert.deepEqual(saved.items.map(s=>s.conflict),[false,true,false])
  assert.equal(saved.items[0].after,'一稿')
  assert.notEqual(saved.items[0].id,ids[0])
  assert.deepEqual(saved.items.slice(1),doc.items.slice(1))
  assert.equal(readFileSync(file,'utf8'),'一\n二\n丙')
})

test('single conflict retry retains original suggestions on invalid output, persistence failure and concurrent editing',async t=>{
  const {app,file,review,ids,retry,doc}=await conflictFixture(t)
  const target=app.library.opened.get(doc.id)
  const valid={id:ids[0],before:'一',after:'一稿'}
  app.bridge.regenerate=async()=>[valid,{...valid,id:ids[1]}]
  await assert.rejects(retry(ids))
  assert.deepEqual((await review(app)).items,doc.items)
  for (const answer of [[],[valid,{...valid,id:ids[1]}],[valid,valid],[{...valid,before:'旧文'}],null]) {
    app.bridge.regenerate=async()=>answer
    await assert.rejects(retry([ids[0]]))
    assert.deepEqual((await review(app)).items,doc.items)
  }
  app.bridge.regenerate=async()=>[valid]
  t.mock.method(target,'persist',()=>{throw Error('写入失败')},{times:1})
  await assert.rejects(retry([ids[0]]),/写入失败/)
  assert.deepEqual((await review(app)).items,doc.items)
  app.bridge.regenerate=async()=>{
    writeFileSync(file,'一\n二\n丙\n新输入')
    return [valid]
  }
  await assert.rejects(retry([ids[0]]),{status:409})
  assert.deepEqual((await review(app)).items.map(s=>s.id),doc.items.map(s=>s.id))
})

test('regeneration cannot resurrect a rejected suggestion or race a second job',async t=>{
  const {app,review,ids,retry,doc}=await conflictFixture(t)
  const job=Promise.withResolvers()
  app.bridge.regenerate=()=>job.promise
  const running=retry([ids[0]])
  await assert.rejects(retry([ids[0]]),{status:409})
  app.library.opened.get(doc.id).decide({ids:[ids[0]],decision:'reject',version:doc.version})
  job.resolve([{id:ids[0],before:'一',after:'改稿'}])
  await assert.rejects(running)
  assert.deepEqual((await review(app)).items,doc.items.slice(1))
})

test('an external edit during validation leaves the original conflict pending',async t=>{
  const {app,review,ids,retry,doc,file}=await conflictFixture(t)
  const target=app.library.opened.get(doc.id)
  const prepare=target.prepareSuggestions.bind(target)
  app.bridge.regenerate=async()=>[{id:ids[0],before:'一',after:'改稿'}]
  t.mock.method(target,'prepareSuggestions',(...args)=>{
    const result=prepare(...args)
    writeFileSync(file,'一\n二\n丙\n新输入')
    return result
  })
  await assert.rejects(retry([ids[0]]),{status:409})
  assert.deepEqual((await review(app)).items.map(s=>s.id),doc.items.map(s=>s.id))
  assert.equal(readFileSync(file,'utf8'),'一\n二\n丙\n新输入')
})

test('single document retry passes only text and conflict details to the temporary CLI and refreshes review',async t=>{
  const {app,review,doc,ids,file}=await conflictFixture(t)
  await select(app,doc.name)
  const stub=join(app.library.home,'mock-codex')
  writeFileSync(stub,`#!${process.execPath}
const fs=require('node:fs')
const args=process.argv
if (!args.includes('--ephemeral') || !args.includes('read-only')) process.exit(1)
const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1]))
if (!schema.properties.edits) process.exit(2)
const input=JSON.parse(fs.readFileSync(0,'utf8').split('\\n').at(-1))
if(input.text!=='一\\n二\\n丙'||input.conflicts.length!==1)process.exit(3)
console.log(JSON.stringify({edits:[{id:input.conflicts[0].id,before:'一',after:'新的建议'}]}))
`,{mode:0o700})
  app.bridge.regenerate=(input,signal)=>generateEdits(stub,input,signal)
  const result=await app.request(app.current,'regenerate',{documentId:doc.id,id:doc.id,ids:[ids[0]],version:doc.version})
  assert.equal(result.processed,1)
  assert.equal(app.state(app.current).suggestions[0].after,'新的建议')
  assert.equal(readFileSync(file,'utf8'),'一\n二\n丙')
})

async function versions(t) {
  const {app,request,folder,restart}=await setup(t)
  const {scope}=await request('documents'),documentId=app.current.doc.id
  const names=['PRODUCT.md','ARCHITECTURE.md']
  const files=names.map(n=>join(folder,n))
  for (const file of files) writeFileSync(file,'初稿')
  const {documents}=await request('read',{scope,names})
  const submit=after=>request('batch',{scope,documents:documents.map(({document:name,version})=>({
    name,version,edits:[{before:'初稿',after}]
  }))})
  // A second author is still an alternative, not a revision of this chat.
  const other=randomUUID()
  for (const {document:name,version} of documents) {
    app.current.workspace.openDocument(folder,name,false).suggest(version,[{before:'初稿',after:'旧版'}],other)
  }
  await submit('新版')
  const review=async (target=app)=>(await target.request(target.current,'taskreview',{documentId})).documents
  const decide=(docs,decision,individual=false)=>app.request(app.current,'taskdecide',{scope,documentId,decision,individual,
    selection:docs.map(({name,id,items,version})=>({name,id,version,ids:items.map(s=>s.id)}))})
  return {app,scope,documentId,files,submit,review,decide,restart}
}

test('two competing drafts per document: detect early, keep latest without applying, then clear all',async t=>{
  const {review,decide,files,restart}=await versions(t)
  const list=await review()
  for (const {items} of list) {
    assert(items.every(s=>s.conflict && s.latestId===items[1].id && !s.textConflict))
    assert.deepEqual(items[1].olderIds,[items[0].id])
  }
  assert.equal((await decide(list,'accept')).skipped,4)
  assert.equal((await decide(list,'latest')).processed,2)
  const next=await review()
  assert(next.every(d=>d.items.length===1 && d.items[0].after==='新版' && !d.items[0].conflict))
  assert.equal((await decide(next,'reject')).processed,2)
  assert.deepEqual(await review(await restart()),[])
  for (const f of files) assert.equal(readFileSync(f,'utf8'),'初稿')
})

test('keeping the latest requires a complete group before batch or single-document removal',async t=>{
  const {app,review,decide,files}=await versions(t)
  const [first,second]=await review()
  for (const item of second.items) {
    await assert.rejects(decide([first,{...second,items:[item]}],'latest'),{status:409})
    assert.deepEqual(new Set(await review()),new Set([first,second]))
  }
  const file=await openInFiles(app,join(app.current.workspace.folder,second.name))
  const keep=items=>app.pageRequest(file,file.key,'decide',{documentId:second.id,version:second.version,
    decision:'latest',ids:items.map(s=>s.id)})
  for (const item of second.items) await assert.rejects(keep([item]),{status:409})
  const state=await keep(second.items)
  assert.deepEqual(state.suggestions.map(s=>s.after),['新版'])
  assert.equal(state.version,second.version)
  const {documents}=await app.pageRequest(file,file.key,'taskreview',{documentId:second.id})
  assert.deepEqual(documents.find(d=>d.id===first.id),first)
  for (const path of files) assert.equal(readFileSync(path,'utf8'),'初稿')
})

test('single review accepts the chosen alternative only, batch reject clears remaining conflicts',async t=>{
  const {review,decide}=await versions(t)
  const [first,second]=await review()
  await assert.rejects(decide([first],'accept',true))
  await decide([{...first,items:first.items.slice(0,1)}],'accept',true)
  const left=await review()
  assert.equal(left.find(d=>d.id===first.id).items[0].after,'新版')
  assert.equal(left.find(d=>d.id===second.id).items.length,2)
  assert.equal((await decide(left,'reject')).processed,3)
  assert.deepEqual(await review(),[])
})

test('overlap retries use newest intent, preserve failed groups, and reject stale keep requests',async t=>{
  const {app,scope,documentId,review,decide,submit,files}=await versions(t)
  const [a,b]=await review()
  const retry=({id,name,version,items})=>app.request(app.current,'regenerate',{id,name,version,scope,documentId,
    ids:[items[1].id],groups:{[items[1].id]:[items[0].id]}})
  app.bridge.regenerate=async({conflicts})=>{
    assert.deepEqual(conflicts.map(s=>s.after),['新版'])
    return [{id:conflicts[0].id,before:'初稿',after:'整合稿'}]
  }
  assert.equal((await retry(a)).processed,1)
  app.bridge.regenerate=async()=>[]
  await assert.rejects(retry(b))
  const result=await review()
  assert.deepEqual(result.find(d=>d.id===b.id).items,b.items)
  assert.deepEqual(result.find(d=>d.id===a.id).items.map(s=>s.after),['整合稿'])
  await submit('第三版')
  await assert.rejects(decide([b],'latest'))
  await assert.rejects(retry(b))
  for (const f of files) assert.equal(readFileSync(f,'utf8'),'初稿')
})

test('one chat revises a nested pending draft without accepting it or reviving stale IDs',async t=>{
  const {app,folder,request,restart}=await setup(t)
  const {scope}=await request('documents'),name='目录/新稿.md'
  await request('batch',{scope,documents:[{name,create:true,text:'第一版\n保留'}]})
  const read=()=>request('read',{scope,name})
  const {text,version,pendingEdits:[first]}=await read()
  assert.equal(text,'')
  const revise=pendingId=>request('batch',{scope,documents:[{name,version,edits:[{pendingId,before:'第一版',after:'新版'}]}]})
  assert.equal((await revise(first.id)).documents[0].pending,1)
  await assert.rejects(revise(first.id))
  const next=await restart()
  const saved=await read()
  assert.deepEqual(saved.pendingEdits.map(s=>[s.before,s.after]),[['','新版\n保留']])
  const doc=next.current.workspace.openDocument(join(folder,'目录'),'新稿.md',false)
  const id=saved.pendingEdits[0].id
  doc.decide({ids:[id],version:doc.state().version,decision:'reject'})
  await assert.rejects(revise(id))
  assert.deepEqual((await read()).pendingEdits,[])
  assert.equal(readFileSync(join(folder,name),'utf8'),'')
})

test('same author supersedes only covered, locatable edits and can continue after unrelated typing',async t=>{
  const {app,request}=await setup(t)
  const doc=app.current.doc
  doc.save({version:doc.state().version,text:'甲\n乙\n丙'})
  const send=edits=>request('suggest',{version:doc.synced,edits})
  await send(['甲','乙','丙'].map(before=>({before,after:before+'稿'})))
  const other=randomUUID()
  doc.suggest(doc.synced,[{before:'甲',after:'别人的稿'}],other)
  const {pendingEdits}=await request('read')
  assert.equal(pendingEdits.length,3)
  assert.throws(()=>doc.suggest(doc.synced,[{pendingId:pendingEdits[0].id,before:'甲稿',after:'坏'}],other))
  doc.save({version:doc.state().version,text:'前言\n甲\n乙\n丙'})
  await send([{before:'甲\n乙',after:'合并'}])
  assert.deepEqual((await request('read')).pendingEdits.map(s=>s.after),['丙稿','合并'])
  assert.equal(doc.data.pending.length,3)
  const before=doc.data.pending.slice()
  t.mock.method(doc,'persist',()=>{throw new Error('写入失败')},{times:1})
  await assert.rejects(send([{before:'甲\n乙',after:'另一稿'}]),/写入失败/)
  assert.deepEqual(doc.data.pending,before)
  doc.save({version:doc.state().version,text:'前言\n甲\n乙\n新丙'})
  await send([{before:'新丙',after:'改丙'}])
  assert.equal((await request('read')).pendingEdits.filter(s=>s.conflict).length,1)
  assert.equal(doc.pendingEdits(other)[0].after,'别人的稿')
})

test('explicit legacy replay checks complete ordered history and preserves other authors',async t=>{
  const {app,request}=await setup(t)
  const doc=app.current.doc
  const {scope,version,document:name}=await request('read')
  const history=['旧','中','新']
  for (const after of history) doc.suggest(version,[{before:'',after}])
  doc.suggest(version,[{before:'',after:'其他'}],randomUUID())
  assert.deepEqual((await request('read')).pendingEdits,[])
  const replay=legacyAfters=>request('batch',{scope,documents:[{name,version,legacyAfters,edits:[{before:'',after:'新'}]}]})
  await assert.rejects(replay(['旧','新']))
  await assert.rejects(replay(['旧','新','中']))
  assert.equal(doc.data.pending.length,4)
  const id=doc.data.pending[2].id
  await replay(history)
  assert.equal(doc.data.pending.length,2)
  assert.equal((await request('read')).pendingEdits[0].id,id)
  assert.equal((await request('read')).text,'')
})

test('legacy consolidation separately checks the original group and current document after manual edits',async t=>{
  const {app,request}=await setup(t)
  const doc=app.current.doc
  const {scope,version:legacyVersion,document:name}=await request('read')
  const legacyAfters=['旧版','新版','第三版']
  for (const after of legacyAfters) doc.suggest(legacyVersion,[{before:'',after}])
  doc.save({version:doc.state().version,text:'用户增加的正文'})
  const {version,text}=await request('read')
  const submit=(legacyBefore,base=version)=>request('batch',{scope,documents:[
    {name,version:base,legacyVersion,legacyBefore,legacyAfters,edits:[{before:text,after:text+'和第三版'}]}
  ]})
  await assert.rejects(submit('错稿'))
  await assert.rejects(submit('',legacyVersion))
  assert.equal(doc.data.pending.length,3)
  await submit('')
  assert.equal(doc.data.pending.length,1)
  assert.equal(doc.state().suggestions[0].conflict,false)
  assert.equal(doc.state().text,text)
  assert.equal((await request('read')).pendingEdits[0].after,text+'和第三版')
})
