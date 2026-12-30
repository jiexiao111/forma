import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'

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
    async preferredThread(ids) {
      const id=ids.find(id=>!archived.has(id))
      return id ? {id} : {allArchived:true}
    },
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
  return {pages,docId,archiveCalls,events,post,restart,legacy,bridge,recent,codexActivated,poll:()=>app.poll()}
}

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
