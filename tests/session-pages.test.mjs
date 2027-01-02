import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'
import { existingAddress } from '../service/addresses.mjs'

function browserUrl(link,id) {
  const deep=new URL(link)
  assert.equal(deep.protocol,'codex:')
  assert.equal(deep.hostname,'threads')
  assert.equal(deep.pathname,'/'+id)
  const url=deep.searchParams.get('browserUrl')
  assert(url)
  return url
}

// Only the Codex bridge is fake. Every page operation goes through its
// original loopback URL, including after the service forgets its views.
async function setup(t,{busyPage,detectSession}={}) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-pages-')))
  const pages=[], archived=new Set(), archiveCalls=[], events=[]
  const bridge={
    async create({kind='readonly'}) {
      const id=randomUUID()
      pages.push({id,kind})
      return id
    },
    async verify({threadId}) { return pages.some(p=>p.id===threadId && p.kind==='readonly') },
    async checkOrdinary(id) { return pages.some(p=>p.id===id && p.kind==='ordinary') },
    async projects() { return [] },
    async ordinaryProject() {},
    async listThreads({query}) {
      const rows=await this.sessionLabels(pages)
      return {threads:rows.filter(r=>!r.archived && r.title===query)}
    },
    async sessionLabels(sessions) {
      return sessions.map(({id})=>({
        id,title:'Forma · 01_forma_'+(pages.findIndex(p=>p.id===id)+1),
        project:'01_forma',archived:archived.has(id)
      }))
    },
    async read(id) { return {turns:[],busy:!!busyPage && id===pages[busyPage-1]?.id} },
    async setArchived(id,value) {
      archiveCalls.push([id,value])
      if (value) archived.add(id)
      else archived.delete(id)
    },
    async isArchived(id) { return archived.has(id) },
    async activeThreadIds(ids) { return new Set(ids.filter(id=>!archived.has(id))) },
    async close() {}
  }
  let app, server
  async function stop() {
    if (server) await new Promise(resolve=>{ server.close(resolve); server.closeAllConnections() })
    await app?.close()
  }
  async function restart() {
    await stop()
    app=new Workbench({home,bridge,notify:event=>events.push(event),detectSession})
    server=await serve(app)
  }
  t.after(async()=>{ await stop(); rmSync(home,{recursive:true,force:true}) })
  await restart()
  const {docId,url,browserUrl:first}=await app.command({action:'newDraft'})
  const taskId=app.current.task.id
  const legacy={id:null,url:app.origin+'/d/'+app.addresses.keyFor(taskId)+'/'}
  const recent=()=>{
    const {current,sessions}=app.views.get(taskId).task.data
    return {current,order:sessions.map(s=>s.id)}
  }
  async function post(page,route,body,status=200) {
    const response=await fetch(page.url+route,{
      method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json',Connection:'close'},
      body:JSON.stringify({documentId:docId,currentId:route==='save' || route==='sessiondetect' ? undefined : page.id,...body})
    })
    const result=await response.json()
    if (status==='invalid') {
      assert(response.status>=400 && response.status<500 || response.status===200 && result.matched===false)
      assert.equal(result.sessionPath,undefined)
      assert.equal(result.session?.currentId,undefined)
    } else assert.equal(response.status,status,result.error)
    return result
  }
  pages[0].url=browserUrl(url,pages[0].id)
  assert.equal(pages[0].url,first)
  for (const kind of ['readonly','ordinary']) {
    const source=pages.at(-1)
    const result=await post(source,'session',{action:'new',kind})
    const page=pages.at(-1)
    page.url=browserUrl(result.openUrl,page.id)
    assert.equal(result.session.currentId,source.id)
    assert.equal(result.session.kind,source.kind)
  }
  assert.deepEqual(pages.map(p=>p.kind),['readonly','readonly','ordinary'])
  assert.equal(new Set(pages.map(p=>p.url)).size,3)
  // Mirror the private codexActivated notification from service/main.mjs.
  const codexActivated=()=>{ app.foregroundEpoch++ }
  return {pages,docId,archiveCalls,events,post,restart,legacy,bridge,recent,codexActivated,poll:()=>app.poll(),workbench:()=>app,server}
}

test('an update can probe the original sidebar after restart without opening any chat',async t=>{
  const {pages,restart,workbench}=await setup(t)
  const page=pages[1]
  const {origin,key}=existingAddress(workbench().library,page.id)
  const url=origin+'/d/'+key+'/'
  assert.equal(url,page.url)
  await restart()
  const response=await fetch(url+'app.js')
  assert.equal(response.status,200)
  assert.equal(response.headers.get('cache-control'),'no-store')
  assert.equal(await response.text(),readFileSync(new URL('../web/app.js',import.meta.url),'utf8'))
  assert.equal(workbench().views.size,0)
})

async function read(page,visible=true) {
  // The first request after a restart can initiate reconnection. Even the
  // transient response must belong to this page, not the last active chat.
  for (let i=0;i<5;i++) {
    const response=await fetch(page.url+(visible?'state?visible=1':'state'),{headers:{Connection:'close'}})
    assert.equal(response.status,200)
    const value=await response.json()
    assert.equal(value.session.currentId,page.id)
    if (value.session.status!=='connecting') return value
  }
  assert.fail('The mock bridge did not finish reconnecting')
}

async function state(page,others) {
  const value=await read(page)
  const {session}=value
  assert.equal(session.kind,page.kind)
  assert.equal(session.status,'connected')
  assert.equal(browserUrl(session.url,page.id),page.url)
  assert.equal(session.history.length,others.length)
  assert.deepEqual(new Map(session.history.map(s=>[s.id,s.kind])),new Map(others.map(p=>[p.id,p.kind])))
  return value
}

test('returning to any of three sidebar pages restores its own mode and history while sharing the task document',async t=>{
  const {pages,docId,post,restart}=await setup(t)
  const [one,two,three]=pages
  const initial=await state(two,[one,three])
  const saved=await post(two,'save',{version:initial.version,text:'共享正文'})
  assert.equal(saved.session.currentId,two.id)
  for (const page of [three,one,two,three]) {
    const current=await state(page,pages.filter(p=>p!==page))
    assert.equal(current.id,docId)
    assert.equal(current.text,'共享正文')
    assert.equal(current.materialScope,initial.materialScope)
  }
  await restart()
  await Promise.all(pages.map(async page=>{
    const current=await state(page,pages.filter(p=>p!==page))
    assert.equal(current.text,'共享正文')
    assert.equal(current.id,docId)
  }))
  assert.equal(pages.length,3)
})

test('visible sidebars retry their own startup checks without activating or opening another chat',async t=>{
  const {pages,bridge,restart,recent,events}=await setup(t)
  const [one,two,three]=pages
  const before=recent()
  const attempts=[]
  const entered=Promise.withResolvers(), resume=Promise.withResolvers()
  let overlap=false
  bridge.checkOrdinary=async id=>{
    attempts.push(id)
    if (attempts.length===1) throw Object.assign(Error(),{code:'ECONNRESET'})
    return true
  }
  bridge.verify=async ({threadId})=>{
    attempts.push(threadId)
    if (attempts.length===2) throw Object.assign(Error(),{code:'BUSY'})
    if (overlap) {
      entered.resolve()
      await resume.promise
    }
    return true
  }
  events.length=0
  await restart()
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  for (const page of [three,one]) {
    const {session}=await read(page)
    assert.equal(session.status,'offline')
    assert.equal(session.retrying,true)
    assert.equal(session.url,undefined)
  }
  t.mock.timers.tick(1499)
  for (const page of [three,one]) await read(page)
  t.mock.timers.tick(1)
  for (const page of [three,one]) await read(page,false)
  assert.deepEqual(attempts,[three.id,one.id])
  await state(three,[one,two])
  // Overlap two tabs of the same sidebar while read-only verification is pending.
  overlap=true
  const pending=Promise.all([state(one,[two,three]),state(one,[two,three])])
  try {
    await Promise.race([entered.promise,pending])
    await setImmediate()
  } finally { resume.resolve() }
  await pending
  assert.deepEqual(attempts,[three.id,one.id,three.id,one.id])
  assert.deepEqual(recent(),before)
  assert.equal(pages.length,3)
  assert(!events.some(e=>e.event==='openWorkbench'))
})

test('a single-session task URL stops after three automatic retries with increasing delays',async t=>{
  const {pages,post,bridge,legacy,restart,recent}=await setup(t)
  const [one,two,three]=pages
  for (const page of [one,two]) await post(three,'unbind',{threadId:page.id,target:'history'})
  const single={...three,url:legacy.url}
  const before=recent()
  const attempts=[]
  bridge.checkOrdinary=async id=>{
    attempts.push(id)
    throw Object.assign(Error(),{code:'ETIMEDOUT'})
  }
  await restart()
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  await read(single)
  for (const [i,delay] of [1500,3000,6000].entries()) {
    t.mock.timers.tick(delay-1)
    assert.equal((await read(single)).session.retrying,true)
    assert.equal(attempts.length,i+1)
    t.mock.timers.tick(1)
    await read(single)
    assert.equal(attempts.length,i+2)
  }
  t.mock.timers.tick(60000)
  const {session}=await read(single)
  assert.equal(session.status,'offline')
  assert(!session.retrying)
  assert.deepEqual(attempts,Array(4).fill(three.id))
  assert.deepEqual(recent(),before)
})

test('a deleted conversation or a rejected permission check never starts a retry loop',async t=>{
  const {pages,bridge,restart}=await setup(t)
  const [one,,three]=pages
  const attempts=[]
  bridge.checkOrdinary=async id=>{
    attempts.push(id)
    throw Object.assign(Error(),{code:'DELETED'})
  }
  bridge.verify=async ({threadId})=>{ attempts.push(threadId); return false }
  await restart()
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  for (const elapsed of [0,1500,60000]) {
    t.mock.timers.tick(elapsed)
    for (const page of [three,one]) {
      const {session}=await read(page)
      assert.equal(session.status,page===three?'deleted':'offline')
      assert(!session.retrying)
    }
  }
  assert.deepEqual(attempts,[three.id,one.id])
})

test('automatic retries stop if Codex has archived the original thread during backoff',async t=>{
  const {pages,bridge,restart,recent,events}=await setup(t)
  const [one,,three]=pages
  const before=recent()
  let attempts=0
  bridge.verify=bridge.checkOrdinary=async()=>{ attempts++; throw Object.assign(Error(),{code:'EPIPE'}) }
  await restart()
  events.length=0
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  for (const page of [one,three]) {
    assert.equal((await read(page)).session.retrying,true)
    await bridge.setArchived(page.id,true)
  }
  for (const elapsed of [1500,60000]) {
    t.mock.timers.tick(elapsed)
    for (const page of [one,three]) assert.equal((await read(page)).session.status,'archived')
  }
  assert.equal(attempts,2)
  assert.deepEqual(recent(),before)
  assert(!events.some(e=>e.event==='openWorkbench'))
})

test('unbinding during backoff revokes the page before it can retry',async t=>{
  const {pages,post,bridge,restart}=await setup(t)
  const [one,two,three]=pages
  let attempts=0
  bridge.verify=async()=>{ attempts++; throw Object.assign(Error(),{code:'BUSY'}) }
  await restart()
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  await state(three,[one,two])
  assert.equal((await read(one)).session.retrying,true)
  await post(three,'unbind',{threadId:one.id,target:'history'})
  t.mock.timers.tick(60000)
  const revoked=await fetch(one.url+'state?visible=1',{headers:{Connection:'close'}})
  assert.equal(revoked.status,404)
  await revoked.json()
  await state(three,[two])
  assert.equal(attempts,1)
})

test('a history switch opens the target chat and its own page without replacing the source page identity',async t=>{
  const {pages,events,post}=await setup(t)
  const [one,two,three]=pages
  for (const [source,target] of [[two,one],[one,three],[three,two],[two,three],[three,one],[one,two]]) {
    events.length=0
    const result=await post(source,'session',{action:'restore',threadId:target.id})
    assert.equal(result.session.currentId,source.id)
    assert.equal(result.session.kind,source.kind)
    const launches=events.filter(e=>e.event==='openWorkbench')
    assert.equal(launches.length,1)
    assert.equal(browserUrl(launches[0].url,target.id),target.url)
    assert.equal(launches[0].browserUrl,target.url)
    await state(source,pages.filter(p=>p!==source))
    await state(target,pages.filter(p=>p!==target))
  }
})

test('a legacy task URL cannot assume or mutate the most recent chat and can explicitly open the correct sidebar',async t=>{
  const {pages,post,legacy,events,archiveCalls,restart}=await setup(t)
  const [one,two,three]=pages
  await restart()
  const {session}=await read(legacy)
  assert.equal(session.needsSelection,true)
  assert.notEqual(session.canDetect,true)
  assert.equal(session.currentId,null)
  assert.deepEqual(new Set(session.history.map(s=>s.id)),new Set(pages.map(p=>p.id)))
  for (const operation of ['sessionarchive','unbind']) {
    await post(legacy,operation,{threadId:three.id,currentId:three.id,archived:true},409)
    await post(legacy,operation,{threadId:two.id,target:'history',archived:true},409)
  }
  assert.deepEqual(archiveCalls,[])
  events.length=0
  await post(legacy,'session',{action:'restore',threadId:two.id})
  assert.equal(events.find(e=>e.event==='openWorkbench')?.browserUrl,two.url)
  await state(two,[one,three])
  assert.equal((await read(legacy)).session.currentId,null)
})

test('a shared URL can start a separate chat on the saved document without assuming a source chat',async t=>{
  const {pages,legacy,post,bridge,recent}=await setup(t)
  const original=pages.at(-1), before=recent()
  const {version}=await read(legacy)
  await post(legacy,'save',{version,text:'周六上午在湖边集合。'})
  for (const fields of [{},{kind:'readonly',currentId:original.id},{kind:'ordinary',threadId:original.id},
    {kind:'ordinary',currentId:undefined},{kind:'readonly',documentId:randomUUID()}]) {
    await post(legacy,'session',{action:'new',...fields},409)
  }
  assert.deepEqual(recent(),before)
  bridge.ordinaryProject=async()=>assert.fail('must not inherit the most recent conversation’s project')
  for (const kind of ['readonly','ordinary']) {
    const count=pages.length
    const result=await post(legacy,'session',{action:'new',kind})
    assert.equal(pages.length,count+1)
    const fresh=pages.at(-1)
    assert.equal(fresh.kind,kind)
    fresh.url=browserUrl(result.openUrl,fresh.id)
    assert.equal(result.session.currentId,null)
    assert.equal(result.session.needsSelection,true)
    assert.equal((await state(fresh,pages.slice(0,-1))).text,'周六上午在湖边集合。')
    assert.equal((await post(legacy,'session',{action:'restore',threadId:original.id})).browserUrl,original.url)
    assert.equal(pages.length,count+1)
    assert.equal(recent().current,original.id)
  }
})

const marker=()=>randomUUID().replaceAll('-','')

function matched(result,page) {
  assert.equal(result.sessionPath,new URL(page.url).pathname)
  assert.equal(result.session.pageId,page.id)
  assert.equal(result.session.currentId,page.id)
  assert.equal(result.session.kind,page.kind)
  assert.equal(result.session.status,'connected')
}

function unmatched(result,reason=result.reason) {
  assert.equal(typeof result.reason,'string')
  assert(result.reason.length>0)
  // No chat ID, sidebar path or partial session may escape a failed check.
  assert.deepEqual(result,{matched:false,reason})
}

test('three legacy sidebars identify their own pinned URL and permissions without activating any chat',async t=>{
  let target
  const calls=[]
  const {pages,legacy,post,events,recent,restart}=await setup(t,{
    async detectSession(request) { calls.push(request); return {threadId:target.id} }
  })
  const [one,two,three]=pages
  const choices=pages.map(({id},i)=>({id,title:'Forma · 01_forma_'+(i+1),project:'01_forma'}))
  const before=recent()
  assert.equal(before.current,three.id)
  events.length=0
  for (const page of [two,one,three,one,two]) {
    if (page===three) await restart()
    const {session}=await read(legacy)
    assert.equal(session.needsSelection,true)
    assert.equal(session.canDetect,true)
    const token=marker()
    calls.length=0
    target=page
    matched(await post(legacy,'sessiondetect',{marker:token}),page)
    assert.equal(calls.length,2)
    for (const {url,choices:offered} of calls) {
      assert.equal(url,legacy.url+'?formaPage='+token)
      assert.deepEqual(new Set(offered),new Set(choices))
    }
    await state(page,pages.filter(p=>p!==page))
    assert.deepEqual(recent(),before)
    assert.equal((await read(legacy)).session.needsSelection,true)
  }
  assert.equal(pages.length,3)
  assert(!events.some(e=>e.event==='openWorkbench'))
})

test('shared pages distinguish a temporary outage from a rejected permission check',async t=>{
  const {pages,legacy,bridge,post}=await setup(t,{detectSession:async()=>({threadId:pages[0].id})})
  const detect=()=>post(legacy,'sessiondetect',{marker:marker()})
  const labels=bridge.sessionLabels
  bridge.sessionLabels=async rows=>rows.map(({id})=>({id}))
  unmatched(await detect(),'unavailable')
  bridge.sessionLabels=labels
  for (const [error,expected] of [
    [{code:'ECONNRESET'},'unavailable'],[{code:'BUSY',retryable:false},'unverified'],[{code:'DELETED'},'unverified']
  ]) {
    bridge.verify=async()=>{throw Object.assign(Error(),error)}
    unmatched(await detect(),expected)
  }
})

test('a native failure at either sidebar check preserves its reason and leaves manual selection available',async t=>{
  let replies
  const {pages,legacy,post,events,recent}=await setup(t,{detectSession:async()=>replies.shift()})
  const before=recent()
  events.length=0
  for (const stage of [1,2]) {
    for (const reason of ['background','window','panel','timeout','permission','ambiguous','unavailable','inactive']) {
      replies=stage===1 ? [{reason}] : [{threadId:pages[0].id},{reason}]
      unmatched(await post(legacy,'sessiondetect',{marker:marker()}),reason)
      assert.equal(replies.length,0)
    }
    const {session}=await read(legacy)
    assert.equal(session.needsSelection,true)
    assert.equal(session.currentId,null)
    assert.deepEqual(new Set(session.history.map(s=>s.id)),new Set(pages.map(p=>p.id)))
    assert.deepEqual(recent(),before)
  }
  replies=[{threadId:randomUUID()}]
  unmatched(await post(legacy,'sessiondetect',{marker:marker()}))
  assert(!events.some(e=>e.event==='openWorkbench'))
  await post(legacy,'session',{action:'restore',threadId:pages[1].id})
  assert.equal(events.find(e=>e.event==='openWorkbench')?.browserUrl,pages[1].url)
  assert.equal(recent().current,pages[1].id)
})

test('native detection cannot bypass duplicate title, archive or task membership filtering',async t=>{
  const calls=[]
  let target
  const {pages,bridge,legacy,post,recent}=await setup(t,{
    async detectSession(request) { calls.push(request); return {threadId:target} }
  })
  const [one,two,three]=pages
  const labels=bridge.sessionLabels
  const foreign=randomUUID()
  const before=recent()
  bridge.sessionLabels=async sessions=>{
    const actual=await labels(sessions)
    return [...actual.map(s=>s.id===three.id ? s : {...s,title:'同名讨论'}),
      {id:foreign,title:'其他任务',project:'01_forma',archived:false}]
  }
  for (target of [one.id,two.id,foreign]) {
    unmatched(await post(legacy,'sessiondetect',{marker:marker()}))
  }
  for (const {choices} of calls) assert.deepEqual(choices.map(c=>c.id),[three.id])
  bridge.sessionLabels=labels
  calls.length=0
  await post(three,'sessionarchive',{threadId:two.id,target:'history',archived:true})
  target=two.id
  unmatched(await post(legacy,'sessiondetect',{marker:marker()}))
  for (const {choices} of calls) assert(!choices.some(c=>c.id===two.id))
  assert.deepEqual(recent(),before)
})

test('the account lookup must uniquely confirm the native title, project and chat ID',async t=>{
  const {pages,bridge,post,legacy,recent}=await setup(t,{
    detectSession:async()=>({threadId:pages[0].id})
  })
  const before=recent()
  const [row]=await bridge.sessionLabels([pages[0]])
  const other={...row,id:randomUUID()}
  const queries=[]
  for (const page of [
    {threads:[row,other]},
    {threads:[row],nextCursor:'more'},
    {threads:[other]},
    {threads:[{...row,project:'另一个工程'}]},
    {threads:[]}
  ]) {
    bridge.listThreads=async ({query})=>{ queries.push(query); return page }
    unmatched(await post(legacy,'sessiondetect',{marker:marker()}))
  }
  assert.deepEqual(queries,Array(5).fill(row.title))
  bridge.listThreads=async()=>({threads:[row]})
  matched(await post(legacy,'sessiondetect',{marker:marker()}),pages[0])
  assert.deepEqual(recent(),before)
})

test('a sidebar change during permission verification invalidates the first match',async t=>{
  const calls=[]
  const {pages,legacy,post,recent,events}=await setup(t,{
    async detectSession({url}) {
      calls.push(url)
      return {threadId:(calls.length===1 ? pages[0] : pages[2]).id}
    }
  })
  const before=recent()
  events.length=0
  const token=marker()
  unmatched(await post(legacy,'sessiondetect',{marker:token}),'stale')
  assert.deepEqual(calls,Array(2).fill(legacy.url+'?formaPage='+token))
  assert.deepEqual(recent(),before)
  assert(!events.some(e=>e.event==='openWorkbench'))
})

test('detection rechecks both read-only and ordinary permissions even for a connected page',async t=>{
  let target
  const {pages,legacy,post,events,bridge,recent}=await setup(t,{
    detectSession:async()=>({threadId:target.id})
  })
  const before=recent()
  events.length=0
  for (target of [pages[1],pages[2]]) {
    matched(await post(legacy,'sessiondetect',{marker:marker()}),target)
    const method=target.kind==='readonly' ? 'verify' : 'checkOrdinary'
    const original=bridge[method]
    const attempts=[]
    bridge[method]=async request=>{ attempts.push(request.threadId ?? request); return false }
    unmatched(await post(legacy,'sessiondetect',{marker:marker()}),'unverified')
    assert(attempts.includes(target.id))
    bridge[method]=original
    assert.deepEqual(recent(),before)
  }
  assert(!events.some(e=>e.event==='openWorkbench'))
})

test('a detection marker is accepted only on the shared address with a valid document',async t=>{
  const calls=[]
  const {pages,legacy,post}=await setup(t,{
    async detectSession(request) { calls.push(request); return {threadId:pages[0].id} }
  })
  for (const invalid of [undefined,null,'','a'.repeat(31),'z'.repeat(32),'A'.repeat(32),marker()+'&other=1']) {
    await post(legacy,'sessiondetect',{marker:invalid},'invalid')
  }
  for (const extra of [{documentId:'stale'},{url:pages[0].url},{threadId:pages[0].id},{title:'Forma'},{project:'01_forma'}]) {
    await post(legacy,'sessiondetect',{marker:marker(),...extra},'invalid')
  }
  await post(pages[0],'sessiondetect',{marker:marker()},'invalid')
  assert.deepEqual(calls,[])
  matched(await post(pages[0],'sessiondetect',{}),pages[0])
  unmatched(await post(pages[1],'sessiondetect',{}))
  for (const {url} of calls) assert([pages[0].url,pages[1].url].includes(url))
})

test('both sidebar checks discard stale replies after a page, binding or foreground change',async t=>{
  for (const stage of [1,2]) for (const change of ['same marker','document','binding','Codex activation']) {
    await t.test(change+' during check '+stage,async t=>{
      const entered=Promise.withResolvers(), resume=Promise.withResolvers()
      let calls=0
      const {pages,legacy,post,recent,codexActivated}=await setup(t,{
        async detectSession() {
          if (++calls===stage) {
            entered.resolve()
            await resume.promise
            // A superseded error must not prompt the user to grant access.
            if (change==='same marker') return {reason:'permission'}
          }
          return {threadId:pages[0].id}
        }
      })
      const body={marker:marker()}
      const pending=post(legacy,'sessiondetect',body)
      let expected
      try {
        await Promise.race([entered.promise,pending.then(()=>assert.fail('native detector was skipped'))])
        if (change==='same marker') matched(await post(legacy,'sessiondetect',body),pages[0])
        if (change==='document') await post(pages[2],'create',{name:'另一篇.md'})
        if (change==='binding') await post(pages[2],'unbind',{threadId:pages[0].id,target:'history'})
        if (change==='Codex activation') {
          assert.equal((await read(legacy)).session.foregroundEpoch,0)
          codexActivated()
        }
        expected=recent()
      } finally {
        resume.resolve()
      }
      unmatched(await pending,'stale')
      assert.deepEqual(recent(),expected)
      const {session}=await read(legacy)
      assert.equal(session.needsSelection,true)
      if (change==='Codex activation') {
        assert.equal(session.foregroundEpoch,1)
        assert.equal((await read(pages[2])).session.foregroundEpoch,undefined)
        matched(await post(legacy,'sessiondetect',body),pages[0])
        assert.deepEqual(recent(),expected)
      }
    })
  }
})

test('a manual restore being verified takes priority over detection on the same task',async t=>{
  const {pages,legacy,post,bridge,events,recent}=await setup(t,{
    detectSession:async()=>({threadId:pages[0].id})
  })
  const entered=Promise.withResolvers(), resume=Promise.withResolvers()
  const verify=bridge.verify
  bridge.verify=async request=>{
    if (request.threadId===pages[1].id) {
      entered.resolve()
      await resume.promise
    }
    return verify(request)
  }
  events.length=0
  const pending=post(legacy,'session',{action:'restore',threadId:pages[1].id})
  try {
    await Promise.race([entered.promise,pending.then(()=>assert.fail('read-only verification was skipped'))])
    unmatched(await post(legacy,'sessiondetect',{marker:marker()}))
  } finally {
    resume.resolve()
  }
  await pending
  assert.equal(recent().current,pages[1].id)
  assert.deepEqual(events.filter(e=>e.event==='openWorkbench').map(e=>e.browserUrl),[pages[1].url])
})

test('an unverifiable read-only page cannot inherit the connection or permissions of another sidebar',async t=>{
  const {pages,bridge,post,restart,events}=await setup(t)
  const [one,two,three]=pages
  const verify=bridge.verify
  bridge.verify=async request=>{
    if (request.threadId===two.id) throw Error('只读权限待核实。')
    return verify(request)
  }
  await restart()
  await state(three,[one,two])
  events.length=0
  await post(three,'session',{action:'restore',threadId:two.id},503)
  assert(!events.some(e=>e.event==='openWorkbench'))
  const {session}=await read(two)
  assert.equal(session.currentId,two.id)
  assert.notEqual(session.kind,'ordinary')
  assert(!(session.status==='connected' && !session.observing && session.kind==='readonly'))
  await state(three,[one,two])
  await state(one,[two,three])
})

test('the menu checks only its own unarchived bindings and the write uses the server-side kind',async t=>{
  const {pages,post,bridge,archiveCalls}=await setup(t)
  const [first,second,ordinary]=pages
  const checked=[]
  bridge.sessionLabels=async (sessions,{archiveCandidates})=>{
    checked.push(archiveCandidates)
    return sessions.map(({id})=>({id,...(archiveCandidates.has(id) ? {archived:false} : {})}))
  }
  const menu=async()=> (await post(first,'sessionlabels',{})).labels
  const before=await menu()
  assert.deepEqual(new Set(checked[0].keys()),new Set([first.id,second.id,ordinary.id]))
  assert.equal(before.find(row=>row.id===first.id).archived,false)
  assert.equal(before.find(row=>row.id===ordinary.id).archived,false)
  assert.deepEqual(archiveCalls,[])
  await post(first,'sessionarchive',{threadId:first.id,target:'current',archived:true})
  const after=await menu()
  assert.deepEqual(new Set(checked[1].keys()),new Set([second.id,ordinary.id]))
  assert.equal(after.find(row=>row.id===first.id).archived,true)
  assert.equal(after.find(row=>row.id===second.id).archived,false)
  assert.deepEqual(archiveCalls,[[first.id,true]])
  const write=bridge.setArchived
  bridge.setArchived=async (id,archived,binding)=>{
    assert.equal(binding,checked[1].get(ordinary.id))
    assert.equal(binding.kind,'ordinary')
    await write(id,archived)
  }
  await post(ordinary,'sessionarchive',{threadId:ordinary.id,kind:'readonly',archived:true})
  assert.deepEqual(archiveCalls,[[first.id,true],[ordinary.id,true]])
})

test('a stale menu or implicit history target can neither archive nor unlink a different chat',async t=>{
  const {pages,post,archiveCalls}=await setup(t)
  const [one,two,three]=pages
  for (const route of ['sessionarchive','unbind']) {
    for (const body of [
      {threadId:three.id,currentId:three.id},
      {threadId:two.id,currentId:three.id},
      {threadId:one.id,currentId:three.id,target:'history'},
      {threadId:three.id},
      {threadId:two.id,target:'history'},
      {threadId:one.id,target:'current'},
      {threadId:two.id,documentId:'old-document'}
    ]) await post(two,route,{...body,archived:true},409)
  }
  assert.deepEqual(archiveCalls,[])
  await state(two,[one,three])
  await post(two,'sessionarchive',{threadId:one.id,target:'history',archived:true})
  await post(two,'sessionarchive',{threadId:one.id,target:'history',archived:false})
  assert.deepEqual(archiveCalls,[[one.id,true],[one.id,false]])
  await post(two,'unbind',{threadId:one.id,target:'history'})
  await state(two,[three])
  await state(three,[two])
})

test('a busy background chat cannot lose its archive guard when its own sidebar is selected',async t=>{
  const {pages,post,archiveCalls,poll}=await setup(t,{busyPage:2})
  const [one,two,three]=pages
  poll()
  await setImmediate()
  assert.equal((await state(two,[one,three])).session.busy,true)
  assert.equal((await state(three,[one,two])).session.busy,false)
  await post(two,'sessionarchive',{threadId:two.id,archived:true},409)
  await post(three,'sessionarchive',{threadId:two.id,target:'history',archived:true},409)
  assert.deepEqual(archiveCalls,[])
  assert.equal((await state(two,[one,three])).session.busy,true)
})

test('all nine page and row combinations archive and unbind only the named chat',async t=>{
  for (let source=0;source<3;source++) for (let row=0;row<3;row++) {
    await t.test('page '+(source+1)+' row '+(row+1),async t=>{
      const {pages,post,archiveCalls}=await setup(t)
      const page=pages[source], threadId=pages[row].id
      const choice={threadId,target:source===row?'current':'history'}
      await post(page,'sessionarchive',{...choice,archived:true})
      const other=pages.find(item=>item.id!==threadId)
      await post(other,'sessionarchive',{threadId,target:'history',archived:false})
      assert.deepEqual(archiveCalls,[[threadId,true],[threadId,false]])
      await post(page,'unbind',choice)
      const remaining=pages.filter(item=>item.id!==threadId)
      for (const item of remaining) await state(item,remaining.filter(p=>p!==item))
      await post(pages[row],'unbind',{threadId,target:'current'},404)
      assert.equal(archiveCalls.length,2)
    })
  }
})

test('unbinding a sidebar revokes its unused HTML preview without blocking a sibling',async t=>{
  const {pages,post,workbench}=await setup(t)
  const [one,two,three]=pages
  writeFileSync(join(workbench().current.workspace.folder,'附录.html'),'<p>临时资料</p>')
  const {version}=await post(three,'save',{version:(await read(three)).version,text:'[附录](附录.html)'})
  const preview=async page=>{
    const frame=await post(page,'previewlink',{at:0,version})
    assert.equal(frame.kind,'html')
    return ()=>fetch(new URL(frame.url,page.url),{headers:{'Sec-Fetch-Dest':'iframe'}})
  }
  const stale=await preview(one)
  await post(three,'unbind',{threadId:one.id,target:'history'})
  assert.equal((await stale()).status,404)
  const current=await preview(two)
  assert.equal(await (await current()).text(),'<p>临时资料</p>')
})

test('a sidebar unbound during a preview request cannot finish opening the file',async t=>{
  const {pages,post,workbench,server,docId,events}=await setup(t)
  const [one,,three]=pages
  writeFileSync(join(workbench().current.workspace.folder,'附录.txt'),'临时资料')
  const {version}=await post(three,'save',{version:(await read(three)).version,text:'[附录](附录.txt)'})
  const started=once(server,'request')
  const req=request(one.url+'previewlink',{method:'POST',
    headers:{Origin:workbench().origin,'Content-Type':'application/json'}})
  const received=once(req,'response')
  req.write('{')
  await started
  await post(three,'unbind',{threadId:one.id,target:'history'})
  req.end(JSON.stringify({at:0,version,documentId:docId,window:true}).slice(1))
  const [res]=await received
  res.resume()
  assert.equal(res.statusCode,404)
  assert(!events.some(event=>event.event==='fileWindow'))
  assert.equal((await post(three,'previewlink',{at:0,version})).text,'临时资料')
})

test('sibling sidebars can redeem only their own reader tickets in either order',async t=>{
  const {pages,post,workbench,events}=await setup(t)
  const [one,two,three]=pages
  writeFileSync(join(workbench().current.workspace.folder,'附录.txt'),'临时资料')
  const {version}=await post(three,'save',{version:(await read(three)).version,text:'[附录](附录.txt)'})
  const open=async page=>{
    await post(page,'previewlink',{at:0,version,window:true})
    const {url}=events.at(-1)
    assert.equal(new URL('.',url).href,page.url)
    return {ticket:new URL(url).searchParams.get('id')}
  }
  const first=await open(one), second=await open(two)
  await post(three,'readpreview',first,404)
  assert.equal((await post(two,'readpreview',second)).text,'临时资料')
  assert.equal((await post(one,'readpreview',first)).text,'临时资料')
  await post(one,'readpreview',first,404)
})

test('opening an image or HTML from one sidebar preserves another sidebar’s preview',async t=>{
  const {pages,post,workbench,events}=await setup(t)
  const [one,two,three]=pages
  const folder=workbench().current.workspace.folder
  writeFileSync(join(folder,'附录.html'),'<p>资料</p>')
  writeFileSync(join(folder,'图.svg'),'<svg></svg>')
  const text='[附录](附录.html) [图](图.svg) ![图](图.svg)'
  const {version,images}=await post(three,'save',{version:(await read(three)).version,text})
  const first=await post(one,'previewlink',{at:0,version})
  const second=await post(two,'previewlink',{at:0,version})
  const frame=(page,preview)=>fetch(new URL(preview.url,page.url),{headers:{'Sec-Fetch-Dest':'iframe'}})
  assert.equal((await frame(one,first)).status,200)
  await post(one,'imagewindow',{imageId:images[0][1]})
  assert.equal(new URL('.',events.at(-1).url).href,one.url)
  await post(two,'previewlink',{at:text.indexOf('[图]'),version,window:true})
  assert.equal(new URL('.',events.at(-1).url).href,two.url)
  await post(three,'unbind',{threadId:one.id,target:'history'})
  assert.equal((await frame(two,second)).status,200)
})

test('unbinding the final chat keeps the document editable without reusing the revoked address',async t=>{
  const {pages,post,legacy,restart,events}=await setup(t)
  const [one,two,three]=pages
  for (const page of [two,three]) await post(one,'unbind',{threadId:page.id,target:'history'})
  events.length=0
  const result=await post(one,'unbind',{threadId:one.id,target:'current'})
  assert.equal(result.detachedPath,new URL(legacy.url).pathname)
  assert.equal(result.session.currentId,null)
  assert.equal(result.session.detached,true)
  assert.equal(result.openUrl,undefined)
  assert(!events.some(e=>e.event==='openWorkbench'))
  await post(one,'save',{version:result.version,text:'expired'},404)
  await post(legacy,'save',{version:result.version,text:'独立编辑'})
  await restart()
  const detached=await read(legacy)
  assert.equal(detached.text,'独立编辑')
  assert.equal(detached.session.currentId,null)
  assert.equal(pages.length,3)
})

test('archiving a background page preserves the active page and session order through restart',async t=>{
  const {pages,post,recent,events,restart}=await setup(t)
  const [,two,three]=pages, before=recent(), count=events.length
  const result=await post(two,'sessionarchive',{threadId:two.id,archived:true})
  assert.equal(result.session.currentId,two.id)
  assert.equal(result.session.status,'archived')
  assert.equal(result.openUrl,undefined)
  assert.deepEqual(recent(),before)
  assert.equal((await read(three)).session.status,'connected')
  await restart()
  assert.equal((await read(two)).session.status,'archived')
  assert.deepEqual(recent(),before)
  await post(two,'sessionarchive',{threadId:two.id,archived:false})
  assert.equal((await read(two)).session.status,'connected')
  assert.deepEqual(recent(),before)
  assert.equal(events.length,count)
})

test('current-row archive and unlink target page 2 even when page 3 was last opened',async t=>{
  const {pages,post,archiveCalls,restart}=await setup(t)
  const [one,two,three]=pages
  await post(two,'sessionarchive',{threadId:two.id,archived:true})
  await post(two,'sessionarchive',{threadId:two.id,archived:true},409)
  assert.deepEqual(archiveCalls,[[two.id,true]])
  await post(three,'sessionarchive',{threadId:two.id,target:'history',archived:false})
  assert.deepEqual(archiveCalls,[[two.id,true],[two.id,false]])
  await state(three,[one,two])
  await post(two,'unbind',{threadId:two.id})
  async function checkRevoked() {
    const old=await fetch(two.url+'state?visible=1')
    assert.equal(old.status,404)
    await old.json()
    await post(two,'sessionarchive',{threadId:three.id,currentId:three.id,archived:true},404)
    await post(two,'unbind',{threadId:one.id,target:'history'},404)
    await state(one,[three])
    await state(three,[one])
    assert.equal(archiveCalls.length,2)
  }
  await checkRevoked()
  await restart()
  await checkRevoked()
})

function sample(note='') {
  return {id:randomUUID(),from:0,to:2,source:'原文',text:'原文',note}
}

test('评论按文档独立保存，重启恢复，旧页面和错误文档不能覆盖，正文不变',async t=>{
  const {pages,post,restart}=await setup(t)
  const [a,b]=pages
  const before=await read(a)
  const items=[sample('缩短'),sample()]
  const result=await post(a,'commentsave',{revision:0,items})
  assert.deepEqual(result,{revision:1,items})
  await post(b,'commentsave',{revision:0,items:[]},409)
  await post(a,'commentsave',{revision:1,items:[],documentId:'other'},409)
  for (const invalid of [[items[0],items[0]],[sample('x'.repeat(2001))],[{...sample(),to:0}]]) {
    await post(a,'commentsave',{revision:1,items:invalid},400)
  }
  await restart()
  const restored=await read(b)
  assert.deepEqual(restored.comments,result)
  assert.equal(restored.text,before.text)
  assert.equal(restored.version,before.version)
})

test('专属页批量投递到本页主聊或已打开的侧聊，忙碌不打断，不改绑，不向陌生目标发送',async t=>{
  const {pages,post,bridge,legacy,recent,workbench}=await setup(t,{busyPage:1})
  const [a,b]=pages
  await read(a)
  const before=recent(), sideId=randomUUID(), wrong=randomUUID(), sent=[], wakes=[]
  const checks=[]
  workbench().detectSession=async request=>{
    checks.push(request)
    return {threadId:sideId}
  }
  bridge.wakeComment=async batch=>{
    wakes.push({...batch,bound:batch.stillBound()})
    throw Error('control unavailable')
  }
  bridge.commentClient=async()=>({async call(method,params) {
    if (method==='thread/list') {
      assert.equal(params.attachedToThreadId,a.id)
      assert.equal(params.currentAccountOnly,true)
      assert.equal(params.archived,false)
      return {data:[{id:wrong,attachedToThreadId:b.id},{id:sideId,name:'试写',attachedToThreadId:a.id}]}
    }
    assert.equal(method,'thread/queue/add')
    const id=randomUUID()
    sent.push({...params,id})
    return {queuedSubmission:{id,clientUserMessageId:params.clientUserMessageId}}
  }})
  const items=[sample('压缩成一句话'),sample()]
  let result=await post(a,'commentsave',{revision:0,items})
  const options=await post(a,'commenttargets',{revision:result.revision})
  assert.deepEqual(options.sides.map(t=>t.id),[sideId])
  for (const [page,data] of [[a,{currentId:b.id}],[legacy,{}],[a,{target:'side',sideId:wrong}],[a,{target:'side'}],
    [a,{target:'side',sideId,currentId:b.id}],[legacy,{target:'side',sideId}],[a,{createSide:true}]]) {
    await post(page,'commentsend',{revision:1,target:'main',...data},409)
  }
  assert.equal(sent.length,0)
  assert.deepEqual(checks,[])
  for (const target of ['main','side']) {
    const data={revision:result.revision,target,sideId:target==='side' ? sideId : undefined}
    const receipt=await post(a,'commentsend',data)
    assert.deepEqual(receipt.items,[])
    await post(a,'commentsend',data,409)
    assert.equal(checks.length,target==='main' ? 0 : 1)
    assert.equal(sent.at(-1).threadId,target==='side' ? sideId : a.id)
    const wake=wakes.at(-1)
    assert.equal(wake.threadId,sent.at(-1).threadId)
    assert.equal(wake.parent,a.id)
    assert.equal(wake.bound,true)
    assert.equal(wake.id,sent.at(-1).id)
    assert.equal(wake.text,sent.at(-1).input[0].text)
    assert.equal(wake.clientId,sent.at(-1).clientUserMessageId)
    assert.match(wake.text,/1\. .*\n原文：原文\n建议：压缩成一句话\n\n2\. .*\n原文：原文$/)
    assert.match(wake.text,target==='main' ? /通过 Forma 提交修改建议/ : /本侧聊回复.*不直接送审/)
    if (target==='side') assert.doesNotMatch(wake.text,/通过 Forma 提交修改建议/)
    result=await post(a,'commentsave',{revision:receipt.revision,items})
  }
  assert.equal(sent.length,2)
  assert.equal(wakes.length,2)
  assert.equal(checks[0].sideChat.parent,a.id)
  assert.equal(checks[0].url,a.url)
  assert.deepEqual(checks[0].choices.map(c=>c.id),[sideId])
  assert.deepEqual(recent(),before)
})

test('断连或回执编号不符时保留原批次并防重，允许从队列和已开始轮次核对',async t=>{
  const {pages,post,bridge}=await setup(t)
  const [a]=pages
  await read(a)
  let id,attempts=0,confirmation,revision=0,wakes=0
  bridge.wakeComment=()=>wakes++
  bridge.commentClient=async()=>({async call(method,params) {
    if (method==='thread/queue/add') {
      attempts++
      id=params.clientUserMessageId
      if (attempts===1) throw Error('disconnect')
      return {queuedSubmission:{id:randomUUID(),clientUserMessageId:randomUUID()}}
    }
    if (method==='thread/queue/list') return {data:[{clientUserMessageId:confirmation==='queue'?id:'other'}]}
    assert.equal(method,'thread/turns/list')
    return {data:[{items:[{type:'userMessage',clientId:confirmation==='turn'?id:'other'}]}]}
  }})
  for (const channel of ['queue','turn']) {
    confirmation=null
    const items=[sample()]
    const saved=await post(a,'commentsave',{revision,items})
    const request={revision:saved.revision,target:'main'}
    const uncertain=await post(a,'commentsend',request)
    assert.equal(uncertain.pending,'主聊')
    assert.deepEqual((await read(a)).comments.items,items)
    await post(a,'commentsend',request,409)
    await post(a,'commentsave',{revision:uncertain.revision,items:[]},409)
    const lookup={revision:uncertain.revision}
    assert.equal((await post(a,'commentstatus',lookup)).pending,'主聊')
    confirmation=channel
    const result=await post(a,'commentstatus',lookup)
    assert.deepEqual(result.items,[])
    revision=result.revision
  }
  assert.equal(attempts,2)
  assert.equal(wakes,0)
})

test('核对侧聊期间新评论抢先保存，旧批次不入队。接口明确拒绝后可继续编辑',async t=>{
  const {pages,post,bridge}=await setup(t)
  const [page]=pages
  await read(page)
  const sideId=randomUUID(), started=Promise.withResolvers(), release=Promise.withResolvers()
  let calls=0
  bridge.commentClient=async()=>({async call(method) {
    if (method==='thread/list') {
      started.resolve()
      await release.promise
      return {data:[{id:sideId,attachedToThreadId:page.id}]}
    }
    calls++
    throw Object.assign(Error('unsupported'),{rpcCode:-32601})
  }})
  await post(page,'commentsave',{items:[sample('原建议')],revision:0})
  const sending=post(page,'commentsend',{revision:1,target:'side',sideId},409)
  await started.promise
  const items=[sample('更新后的建议')]
  await post(page,'commentsave',{items,revision:1})
  release.resolve()
  await sending
  assert.equal(calls,0)
  const refused=await post(page,'commentsend',{revision:2,target:'main'})
  assert.match(refused.error,/未接受/)
  assert.deepEqual(refused.items,items)
  assert(!refused.pending)
  await post(page,'commentsave',{revision:refused.revision,items:[]})
  assert.equal(calls,1)
})

test('评论恢复须明确确认，进行中不能解锁，断连重启后可在其他页面恢复且不会重发',async t=>{
  const {pages,post,restart,bridge}=await setup(t)
  const [a,b]=pages, items=[sample('保留')]
  await read(a)
  const started=Promise.withResolvers(), release=Promise.withResolvers()
  let sends=0
  bridge.commentClient=async()=>({async call(method){
    assert.equal(method,'thread/queue/add')
    sends++
    started.resolve()
    await release.promise
    throw Error('lost before enqueue')
  }})
  await post(a,'commentsave',{revision:0,items})
  const sending=post(a,'commentsend',{revision:1,target:'main'})
  await started.promise
  const restore={revision:2,confirm:true}
  try { await post(b,'commentrestore',restore,409) }
  finally { release.resolve() }
  assert.equal((await sending).pending,'主聊')
  await restart()
  await read(b)
  assert.deepEqual(await post(b,'commentread',{}),{revision:2,items,pending:'主聊'})
  await post(b,'commentrestore',{revision:2},409)
  await post(b,'commentrestore',{...restore,documentId:'other'},409)
  const restored=await post(b,'commentrestore',restore)
  assert.deepEqual(restored,{revision:3,items})
  await post(a,'commentrestore',restore,409)
  await post(a,'commentstatus',{revision:2},409)
  await post(b,'commentsave',{revision:3,items:[]})
  assert.equal(sends,1)
})

test('恢复前核对迟到回执，旧核对结果不能清空后来恢复和修改的草稿',async t=>{
  const {pages,post,bridge}=await setup(t)
  const [page,b]=pages
  await read(page)
  let clientId,sends=0,wait
  bridge.commentClient=async()=>({async call(method,params){
    if (method==='thread/queue/add') {
      clientId=params.clientUserMessageId
      sends++
      throw Error('lost response')
    }
    assert.equal(method,'thread/queue/list')
    if (wait) { wait.started.resolve(); await wait.release.promise }
    return {data:[{clientUserMessageId:clientId}]}
  }})
  const items=[sample('待核对')]
  const send=async revision=>{
    const saved=await post(page,'commentsave',{revision,items})
    const held=await post(page,'commentsend',{revision:saved.revision,target:'main'})
    return {revision:held.revision,confirm:true}
  }
  const confirmed=await post(page,'commentrestore',await send(0))
  assert.deepEqual(confirmed,{revision:3,items:[]})
  const held=await send(confirmed.revision)
  wait={started:Promise.withResolvers(),release:Promise.withResolvers()}
  const checking=post(page,'commentstatus',held,409)
  await wait.started.promise
  const restored=await post(b,'commentrestore',held)
  const edited=await post(b,'commentsave',{revision:restored.revision,items:[sample('另一版')]})
  wait.release.resolve()
  await checking
  assert.deepEqual(await post(page,'commentread',{}),edited)
  assert.equal(sends,2)
})

test('失去侧聊或核对服务后仍能明确恢复，新建主聊未被索引时不投递',async t=>{
  const {pages,post,bridge,workbench}=await setup(t)
  const [page]=pages, sideId=randomUUID(),items=[sample()]
  workbench().detectSession=async()=>({threadId:sideId})
  await read(page)
  let active=false,listed=true,sends=0
  bridge.activeThreadIds=async()=>new Set(active?[page.id]:[])
  bridge.commentClient=async()=>({async call(method){
    if(method==='thread/list')return {data:listed?[{id:sideId,attachedToThreadId:page.id}]:[]}
    assert.equal(method,'thread/queue/add')
    sends++
    throw Error('no response')
  }})
  await post(page,'commentsave',{revision:0,items})
  const first=await post(page,'commentsend',{revision:1,target:'main'},409)
  assert.match(first.error,/主聊发一条消息/)
  active=true
  for(const [i,target] of ['side','main'].entries()){
    const held=await post(page,'commentsend',{revision:1+2*i,target,sideId:i?undefined:sideId})
    if(!i) listed=false
    else bridge.commentClient=async()=>{throw Error('offline')}
    await post(page,'commentstatus',{revision:held.revision},409)
    const restored=await post(page,'commentrestore',{revision:held.revision,confirm:true})
    assert.deepEqual(restored.items,items)
    assert(!restored.pending)
  }
  assert.equal(sends,2)
})

test('同名同选文按任务相对路径和文档版本区分，不泄露目录；原文变化不沿用旧位置',async t=>{
  const {post,workbench,bridge,pages}=await setup(t)
  const app=workbench(), folder=realpathSync(mkdtempSync(join(tmpdir(),'forma-comment-task-')))
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  const sent=[]
  bridge.commentClient=async()=>({async call(method,params){
    assert.equal(method,'thread/queue/add')
    sent.push(params.input[0].text)
    return {queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
  }})
  for(const sub of ['甲','乙']){
    const path=join(folder,sub,'纪要.md')
    mkdirSync(join(folder,sub));writeFileSync(path,'原文和原文')
    const doc=app.library.open({path})
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
    const view=app.view(doc)
    await app.connect(view,'new',{kind:'readonly',project:undefined})
    const page=pages.at(-1)
    page.url=view.urlFor(page.id)
    const state=await read(page)
    const items=[{...sample(),from:3,to:5},{...sample(),from:1,to:3},{...sample(),from:0,to:2,detached:true}]
    const {revision}=await post(page,'commentsave',{documentId:state.id,revision:0,items})
    await post(page,'commentsend',{documentId:state.id,revision,target:'main'})
    const msg=sent.at(-1)
    assert(msg.includes(sub+'/纪要.md') && msg.includes(doc.synced))
    assert(!msg.includes(folder))
    assert.match(msg,/UTF-16 范围 \[3, 5\)/)
    assert.match(msg,/2\. 原文已变化，需重新定位/)
    assert.match(msg,/3\. 原文已变化，需重新定位/)
  }
  assert.notEqual(sent[0],sent[1])
})

async function fileComments(t) {
  const ctx=await setup(t)
  const {pages,post,bridge,workbench,docId,events}=ctx
  const app=workbench(), [other,,bound]=pages
  const {url}=await app.command({action:'manageFile',file:{
    operation:'open',folder:false,path:app.current.doc.path,docId
  }})
  const fileState=async()=> (await fetch(url+'state?visible=1')).json()
  const state=await fileState()
  const file={url,id:state.session.commentToken}
  assert(file.id && !JSON.stringify(state).includes(bound.id))
  const items=[sample('周三改成周四')]
  const saved=await post(file,'commentsave',{revision:0,items})
  const data={target:'main',revision:saved.revision}
  const opened=Promise.withResolvers(), sent=[], side=randomUUID()
  const listed=[{id:side,name:'讨论稿',attachedToThreadId:bound.id}]
  events.length=0
  app.notify=event=>{
    events.push(event)
    if (event.event==='openWorkbench') opened.resolve(event)
  }
  bridge.commentClient=async()=>({async call(method,params) {
    if (method==='thread/list') {
      assert.equal(params.attachedToThreadId,bound.id)
      return {data:[...listed,{id:randomUUID(),attachedToThreadId:other.id}]}
    }
    assert.equal(method,'thread/queue/add')
    sent.push(params)
    return {queuedSubmission:{id:randomUUID(),clientUserMessageId:params.clientUserMessageId}}
  }})
  async function probe(page=bound) {
    for (let i=0;i<10;i++) {
      const {commentProbe}=await read(page)
      if (commentProbe) return commentProbe
    }
    assert.fail('未收到本次发送的侧栏就绪请求')
  }
  return {...ctx,app,file,fileState,other,bound,opened:opened.promise,probe,saved,data,sent,side,listed}
}

for (const mode of ['已打开','未打开','显示其他会话']) {
  test('所有文件发送评论，侧栏'+mode+'，仅向绑定主聊入队一次',async t=>{
    const {app,post,file,bound,other,data,events,sent,opened,probe,recent}=await fileComments(t)
    const before=recent()
    assert.equal(before.current,bound.id)
    let shown=mode==='已打开'
    app.detectSession=async request=>{
      assert.equal(request.fileLaunch,true)
      assert.equal(request.url,bound.url)
      assert.deepEqual(request.choices.map(c=>c.id),[bound.id])
      return shown ? {threadId:bound.id} : {reason:'panel'}
    }
    if (mode!=='未打开') {
      // Both pages keep reporting visible, including the background one.
      await read(bound)
      await read(other)
    }
    const sending=post(file,'commentsend',data)
    if (mode==='显示其他会话') {
      const old=await probe()
      await post(bound,'commentready',{probe:old})
      await opened
      assert.notEqual(await probe(),old)
      await post(bound,'commentready',{probe:old})
      await post(bound,'commentready',{probe:await probe()})
      assert.equal(sent.length,0)
    }
    if (mode!=='已打开') {
      const event=await opened
      assert.equal(browserUrl(event.url,bound.id),bound.url)
      assert.equal(event.url,(await read(bound,false)).session.url)
    }
    assert.equal((await read(bound,false)).commentProbe,undefined)
    assert.equal((await read(other)).commentProbe,undefined)
    const ready={probe:await probe()}
    await post(other,'commentready',ready)
    await post(bound,'commentready',{...ready,documentId:'另一篇'})
    await post(bound,'commentready',{probe:'旧请求'})
    await post(file,'commentsend',data,409)
    await post(other,'commentsend',data,409)
    assert.equal(sent.length,0)
    shown=true
    await Promise.all([post(bound,'commentready',ready),post(bound,'commentready',ready)])
    assert.deepEqual((await sending).items,[])
    await post(file,'commentsend',data,409)
    assert.deepEqual(sent.map(s=>s.threadId),[bound.id])
    assert.match(sent[0].input[0].text,/周三改成周四/)
    assert.equal(events.filter(e=>e.event==='openWorkbench').length,mode==='已打开'?0:1)
    assert.deepEqual(recent(),before)
  })
}

for (const otherVisible of [false,true]) {
  test('未授权窗口识别，'+(otherVisible?'两页':'仅绑定页')+'轮询时先打开一次，再等新回报',async t=>{
    const {app,post,file,bound,other,data,events,sent,opened,probe}=await fileComments(t)
    app.detectSession=async()=>({reason:'permission'})
    await read(bound)
    if (otherVisible) await read(other)
    const sending=post(file,'commentsend',data)
    const old=await probe()
    await post(bound,'commentready',{probe:old})
    assert.equal(browserUrl((await opened).url,bound.id),bound.url)
    await post(bound,'commentready',{probe:old})
    assert.deepEqual(sent,[])
    await post(bound,'commentready',{probe:await probe()})
    assert.deepEqual((await sending).items,[])
    assert.deepEqual(sent.map(s=>s.threadId),[bound.id])
    assert.equal(events.filter(e=>e.event==='openWorkbench').length,1)
  })
}

test('侧栏超时保留草稿，旧回报不能完成重试，等待期间换绑不投递',async t=>{
  const {app,post,file,fileState,bound,other,data,saved,opened,probe,sent}=await fileComments(t)
  app.timeout=150
  const first=post(file,'commentsend',data,409)
  await opened
  const old=await probe()
  assert.match((await first).error,/尚未就绪/)
  assert.deepEqual((await fileState()).comments,saved)
  app.timeout=5000
  const next=post(file,'commentsend',data,409)
  const current=await probe()
  assert.notEqual(current,old)
  await post(bound,'commentready',{probe:old})
  await post(bound,'session',{action:'restore',threadId:other.id})
  await post(bound,'commentready',{probe:current})
  await next
  const state=await fileState()
  assert.deepEqual(state.comments,saved)
  assert.notEqual(state.session.commentToken,file.id)
  await post(file,'commentsend',data,409)
  assert.deepEqual(sent,[])
})

test('主窗口只接收临时编号，多个侧聊切到所选项并确认前不投递，不等待 Forma 页面回报',async t=>{
  const {app,bridge,post,file,other,bound,side,listed,data,sent,events,saved,fileState}=await fileComments(t)
  const previous=randomUUID()
  listed.unshift({id:previous,name:'另一侧聊',attachedToThreadId:bound.id})
  const checks=[], opening=Promise.withResolvers(), ready=Promise.withResolvers()
  app.detectSession=async request=>{ checks.push(request); return {reason:'panel'} }
  await post(file,'commentsend',{...data,currentId:other.id},409)
  await post(file,'commentsend',{...data,currentId:bound.id},409)
  const {sides}=await post(file,'commenttargets',{revision:data.revision})
  assert.equal(sides.length,2)
  assert(!JSON.stringify(sides).includes(side) && !JSON.stringify(sides).includes(previous))
  await post(file,'commentsend',{...data,target:'side',sideId:side},409)
  const request={...data,target:'side',sideId:sides.find(s=>s.title.startsWith('讨论稿')).id}
  await post(file,'commentsend',{...request,createSide:true},409)
  assert.deepEqual(checks,[])
  app.detectSession=async request=>{
    checks.push(request)
    opening.resolve()
    return ready.promise
  }
  const sending=post(file,'commentsend',request)
  try {
    await Promise.race([opening.promise,sending])
    assert.equal(checks.length,1)
    assert.equal(checks[0].fileLaunch,true)
    assert.equal(checks[0].url,bound.url)
    assert.equal(checks[0].sideChat.parent,bound.id)
    assert.equal(checks[0].sideChat.parentTitle,(await bridge.sessionLabels([bound]))[0].title)
    assert.deepEqual(checks[0].choices,[{id:side,title:'讨论稿'}])
    assert.equal((await read(bound)).commentProbe,undefined)
    await post(file,'commentsend',request,409)
    await post(bound,'commentsend',{...data,target:'side',sideId:side},409)
    assert.deepEqual((await fileState()).comments,saved)
    assert.deepEqual(sent,[])
  } finally { ready.resolve({threadId:side}) }
  assert.deepEqual((await sending).items,[])
  await post(file,'commentsend',request,409)
  assert.equal(checks.length,1)
  assert.deepEqual(events,[])
  assert.deepEqual(sent.map(s=>s.threadId),[side])
})

for (const fromFiles of [false,true]) {
  test((fromFiles?'主窗口':'专属侧栏')+'仅在没有可用侧聊且明确要求创建时新建，确认后只投递一次',async t=>{
    const {app,bridge,post,file,bound,side,listed,saved,data,sent,events,recent}=await fileComments(t)
    const page=fromFiles ? file : bound
    const before=recent(), checks=[]
    const request={...data,target:'side',createSide:true}
    const [{title}]=await bridge.sessionLabels([bound])
    // The native input can be ready before its empty chat appears in thread/list.
    const client=await bridge.commentClient()
    let lookups=0
    bridge.commentClient=async()=>({async call(method,params) {
      if (method==='thread/list' && checks.length && ++lookups===(fromFiles ? 2 : 1)) {
        listed.push({id:side,attachedToThreadId:bound.id})
      }
      return client.call(method,params)
    }})
    app.detectSession=async check=>{
      checks.push(check)
      assert.deepEqual(sent,[])
      await post(page,'commentsend',request,409)
      return {threadId:bound.id}
    }
    listed.length=0
    assert.deepEqual((await post(page,'commenttargets',{revision:data.revision})).sides,[])
    await post(page,'commentsend',{...data,target:'side'},409)
    assert.deepEqual(checks,[])
    assert.deepEqual((await read(bound)).comments,saved)
    assert.deepEqual((await post(page,'commentsend',request)).items,[])
    await post(page,'commentsend',request,409)
    assert.deepEqual(checks,[{fileLaunch:true,url:bound.url,choices:[{id:bound.id,title}],
      sideChat:{parent:bound.id,parentTitle:title,create:true}}])
    assert(lookups>=(fromFiles ? 2 : 1))
    assert.deepEqual(sent.map(s=>s.threadId),[side])
    assert.match(sent[0].input[0].text,/只在本侧聊回复.*不直接送审/)
    assert.deepEqual(events,[])
    assert.deepEqual(recent(),before)
  })
}

test('主聊不在前台时先打开绑定主聊，仍须确认所选原生侧聊后才投递',async t=>{
  const {app,post,file,bound,side,data,opened,probe,sent,events}=await fileComments(t)
  const {sides}=await post(file,'commenttargets',{revision:data.revision})
  const checks=[]
  app.detectSession=async request=>{
    if (!request.sideChat) return {threadId:bound.id}
    checks.push(request.choices[0].id)
    return checks.length===1 ? {reason:'panel'} : {threadId:side}
  }
  const sending=post(file,'commentsend',{...data,target:'side',sideId:sides[0].id})
  const event=await Promise.race([opened,sending])
  assert.equal(browserUrl(event.url,bound.id),bound.url)
  assert.deepEqual(sent,[])
  await post(bound,'commentready',{probe:await probe()})
  assert.deepEqual((await sending).items,[])
  assert.deepEqual(checks,[side,side])
  assert.equal(events.filter(e=>e.event==='openWorkbench').length,1)
  assert.deepEqual(sent.map(s=>s.threadId),[side])
})

test('创建请求到达时已有侧聊，不再新建。无法确认目标侧聊时保留草稿，不改投主聊',async t=>{
  const {app,post,bound,other,listed,side,data,sent,saved}=await fileComments(t)
  const request={...data,target:'side'}
  const existing=listed.pop()
  assert.deepEqual((await post(bound,'commenttargets',{revision:data.revision})).sides,[])
  listed.push(existing)
  let checks=0
  app.detectSession=async()=>{checks++; return {threadId:side}}
  await post(bound,'commentsend',{...request,createSide:true},409)
  assert.equal(checks,0)
  listed.push({...existing,id:randomUUID()})
  const duplicate=await post(bound,'commentsend',{...request,sideId:side},409)
  assert.match(duplicate.error,/同名侧聊/)
  listed.pop()
  assert.equal(checks,0)
  for (const result of [{reason:'permission'},{reason:'timeout'},{threadId:other.id}]) {
    app.detectSession=async()=>{checks++; return result}
    const refusal=await post(bound,'commentsend',{...request,sideId:side},409)
    if (result.reason==='permission') assert.match(refusal.error,/辅助功能/)
    assert.deepEqual((await read(bound)).comments,saved)
  }
  assert.equal(checks,3)
  assert.deepEqual(sent,[])
})

for (const mode of ['未授权','确认了别的主聊','未查到新侧聊','并发出现两个新侧聊','入队复核时出现第二条侧聊']) {
  test('桌面创建侧聊时'+mode+'，仅请求创建一次，保留草稿且不投递',async t=>{
    const {app,post,bridge,bound,other,listed,data,sent,saved,events}=await fileComments(t)
    const first=listed.pop(), checks=[]
    const second={id:randomUUID(),name:'另一个',attachedToThreadId:bound.id}
    if (mode==='入队复核时出现第二条侧聊') {
      const client=await bridge.commentClient()
      bridge.commentClient=async()=>({async call(method,params) {
        const result=await client.call(method,params)
        if (method==='thread/list' && listed.length===1) listed.push(second)
        return result
      }})
    }
    app.detectSession=async request=>{
      checks.push(request)
      if (mode==='未授权') return {reason:'permission'}
      if (mode!=='未查到新侧聊') listed.push(first)
      if (mode==='并发出现两个新侧聊') listed.push(second)
      return {threadId:mode==='确认了别的主聊' ? other.id : bound.id}
    }
    await post(bound,'commentsend',{...data,target:'side',createSide:true},409)
    assert.equal(checks.length,1)
    assert.equal(checks[0].sideChat.create,true)
    assert.deepEqual((await read(bound)).comments,saved)
    assert.deepEqual(events,[])
    assert.deepEqual(sent,[])
  })
}

for (const change of ['侧聊改属其他主聊','侧聊改名','草稿被修改']) {
  test('等待原生侧聊时'+change+'，确认也不投递，保留最新草稿',async t=>{
    const {app,post,bound,other,listed,side,data,sent,saved}=await fileComments(t)
    let expected=saved, checks=0
    app.detectSession=async()=>{
      checks++
      if (change==='侧聊改属其他主聊') listed[0].attachedToThreadId=other.id
      else if (change==='侧聊改名') listed[0].name='新名称'
      else expected=await post(other,'commentsave',{revision:data.revision,items:[sample('最新建议')]})
      return {threadId:side}
    }
    await post(bound,'commentsend',{...data,target:'side',sideId:side},409)
    assert.equal(checks,1)
    assert.deepEqual(sent,[])
    assert.deepEqual((await read(bound)).comments,expected)
  })
}

test('独立浏览器按专属地址打开会话，等待时评论更新则取消投递',async t=>{
  const {post,other,opened,probe,data,sent}=await fileComments(t)
  const sending=post(other,'commentsend',{...data,waitForSidebar:true},409)
  assert.equal(browserUrl((await opened).url,other.id),other.url)
  const ready={probe:await probe(other)}
  const changed=await post(other,'commentsave',{revision:data.revision,items:[sample('新建议')]})
  await post(other,'commentready',ready)
  await sending
  assert.deepEqual((await read(other)).comments,changed)
  assert.deepEqual(sent,[])
})
