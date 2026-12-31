import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as delay} from 'node:timers/promises'
import {checkedPolicy} from '../scripts/desktop-list/policy.mjs'
import {prepareHook} from '../scripts/desktop-list/preload.mjs'
import {prepareProfile} from '../scripts/desktop-list/reload.mjs'
import {awaitFirstProbe} from '../scripts/desktop-list/review-host.mjs'
import {startProtected} from '../scripts/desktop-list/startup.mjs'

function fixture(t,{empty=false}={}) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-probe-')))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const folder=join(cwd,'task'),home=join(cwd,'home'),dir=join(cwd,'.codex')
  const profile='forma_trial_test',threadId=randomUUID(),projectId=randomUUID()
  const options={cwd,folder,profile,projectId,home,extensions:['.md','.markdown']}
  mkdirSync(home)
  mkdirSync(dir)
  mkdirSync(join(folder,'notes'),{recursive:true})
  const names=empty?['test.js']:['当前.md','notes/旧稿.MARKDOWN','test.js']
  for (const name of names) writeFileSync(join(folder,name),'样例')
  const paths=prepareProfile(options)
  prepareHook(cwd)
  const sourcePath=join(dir,'hooks.json'),binding=join(dir,'trial-session.json')
  const {matcher,hooks:[command]}=JSON.parse(readFileSync(sourcePath,'utf8')).hooks.PreToolUse[0]
  const hook={sourcePath,command:command.command,matcher,enabled:true,trustStatus:'trusted',
    handlerType:'command',eventName:'preToolUse',async:false}
  const project={id:projectId,roots:[{path:cwd}]}
  const thread={id:threadId,cwd,projectId,ephemeral:false}
  const visual='/Users/example/.codex/visualizations/2026/12/31/'+threadId
  const file=(path,access='read')=>({path:{type:'path',path},access})
  const entries=[
    ...['root','slash_tmp','tmpdir'].map(kind=>({path:{type:'special',value:{kind}},access:kind==='root'?'read':'write'})),
    ...[cwd,visual].flatMap(p=>[file(p,'write'),...['.git','.agents','.codex','.aws'].map(n=>file(join(p,n)))]),
    ...paths.map(p=>file(p))
  ]
  const trace=[],params={},client={
    ready:Promise.resolve(),
    async call(method,args) {
      trace.push(method)
      params[method]=args
      if (method==='project/read') return {project}
      if (method==='hooks/list') return {data:[{cwd,errors:[],hooks:[hook]}]}
      if (method==='thread/start') return {thread}
      assert.ok(['thread/inject_items','thread/name/set','thread/settings/update'].includes(method))
      assert.equal(args.threadId,threadId)
      return {}
    },
    async close(){ trace.push('close') }
  }
  function saved(actualHome,id) {
    trace.push('saved')
    assert.equal(actualHome,home)
    assert.equal(id,threadId)
    return {id,cwd,project_id:projectId,approval_mode:'on-request',archived:0,
      sandbox_policy:JSON.stringify({type:'managed',network:'restricted',file_system:{type:'restricted',entries}})}
  }
  const start=(overrides={})=>startProtected(options,{client,saved,timeoutMs:100,intervalMs:1,...overrides})
  return {start,saved,thread,project,hook,binding,trace,params,paths,visual,entries,profile,client,home}
}

test('selects protection last and verifies all stored paths before and after releasing the writer',async t=>{
  const {start,thread,trace,params,binding,paths,visual,profile}=fixture(t)
  const result=await start()
  assert.equal(result.threadId,thread.id)
  assert.equal(result.visual,visual)
  assert.deepEqual(result.paths,paths)
  assert.deepEqual(JSON.parse(readFileSync(binding,'utf8')),{threadId:thread.id,enabled:true})
  const steps=['project/read','hooks/list','thread/start','thread/inject_items','thread/name/set','thread/settings/update']
  assert.deepEqual(trace.filter(step=>step.startsWith('thread/')),steps.slice(2))
  for (const step of steps.slice(0,2)) assert.ok(trace.includes(step) && trace.indexOf(step)<trace.indexOf('thread/start'))
  const closed=trace.indexOf('close')
  assert.ok(trace.slice(trace.indexOf('thread/settings/update')+1,closed).includes('saved'))
  assert.ok(closed>0 && trace.slice(closed+1).includes('saved'))
  assert.deepEqual(params['thread/start'],{cwd:thread.cwd,projectId:thread.projectId,ephemeral:false,permissions:profile})
  assert.deepEqual(params['thread/settings/update'],{threadId:thread.id,permissions:profile})
})

test('only the creating app-server may omit the desktop output root and its four protected paths',async t=>{
  const {start,saved,thread,home,paths,visual,entries}=fixture(t)
  const desktop=entries.splice(entries.findIndex(e=>e.path.path===visual),5)
  assert.equal(entries.length,8+paths.length)
  const result=await start()
  assert.equal(result.threadId,thread.id)
  assert.deepEqual(result.paths,paths)
  assert.equal(result.visual,undefined)
  const expected={threadId:thread.id,cwd:thread.cwd,projectId:thread.projectId,paths}
  const active=()=>checkedPolicy(saved(home,thread.id),expected)
  assert.throws(active,/可视化目录/)
  entries.push(desktop[0])
  assert.throws(active,/权限条目缺失/)
  entries.push(...desktop.slice(1))
  assert.equal(active().identity.visual,visual)
})

test('an empty but valid profile cannot create a trial conversation',async t=>{
  const {start,paths,trace,binding}=fixture(t,{empty:true})
  assert.deepEqual(paths,[])
  await assert.rejects(start())
  assert.ok(!trace.includes('thread/start'))
  assert.ok(!existsSync(binding))
})

test('untrusted hooks or a different project root prevent even creating the desktop conversation',async t=>{
  for (const invalid of ['trust','project']) {
    const {start,hook,project,trace,binding}=fixture(t)
    if (invalid==='trust') hook.trustStatus='untrusted'
    else project.roots[0].path+='/elsewhere'
    await assert.rejects(start())
    assert.ok(!trace.includes('thread/start'))
    assert.ok(!existsSync(binding))
  }
})

test('a different returned project cannot receive binding or settings updates',async t=>{
  const {start,thread,trace,binding}=fixture(t)
  thread.projectId=randomUUID()
  await assert.rejects(start())
  assert.deepEqual(trace.filter(step=>step.startsWith('thread/')),['thread/start'])
  assert.ok(!existsSync(binding))
})

test('a stale scan, corrupted profile or existing binding stops startup without replacing the association',async t=>{
  for (const invalid of ['scan','profile','binding']) {
    const {start,thread,trace,binding}=fixture(t)
    const old=JSON.stringify({threadId:randomUUID(),enabled:true})
    if (invalid==='scan') writeFileSync(join(thread.cwd,'task/notes/临时新增.md'),'新增')
    if (invalid==='profile') writeFileSync(join(thread.cwd,'.codex/config.toml'),'invalid')
    if (invalid==='binding') writeFileSync(binding,old)
    await assert.rejects(start())
    assert.ok(!trace.includes('thread/start'))
    if (invalid==='binding') assert.equal(readFileSync(binding,'utf8'),old)
    else assert.ok(!existsSync(binding))
  }
})

test('temporary storage lag is retried without creating or configuring the conversation twice',async t=>{
  const {start,saved,entries,thread,trace}=fixture(t)
  const last=entries.pop()
  const result=await start({saved:(home,id)=>{
    const row=saved(home,id)
    if (!entries.includes(last)) entries.push(last)
    return row
  }})
  assert.equal(result.threadId,thread.id)
  assert.ok(trace.slice(0,trace.indexOf('close')).filter(step=>step==='saved').length>=2)
  for (const method of ['thread/start','thread/settings/update']) assert.equal(trace.filter(s=>s===method).length,1)
})

test('a partial list and a rollback during writer shutdown both prevent successful startup',async t=>{
  for (const stage of ['initial','close']) {
    const {start,entries,trace,client}=fixture(t)
    if (stage==='initial') entries.pop()
    else {
      const close=client.close
      client.close=async()=>{ await close(); entries.splice(-2) }
    }
    await assert.rejects(start())
    assert.ok(trace.includes('saved'))
    assert.ok(trace.includes('close'))
    assert.equal(trace.filter(s=>s==='thread/start').length,1)
  }
})

function probeFixture(t) {
  const {home,thread,entries,profile,visual,saved}=fixture(t)
  const {id:threadId,cwd,projectId}=thread
  const options={cwd,home,threadId,projectId,profile,folder:join(cwd,'task'),extensions:['.md','.markdown']}
  const rollout=join(home,'sessions','rollout-'+threadId+'.jsonl')
  mkdirSync(join(home,'sessions'))
  const log=(file,records)=>writeFileSync(file,records.map(r=>JSON.stringify(r)).join('\n')+'\n')
  const policy=JSON.parse(saved(home,threadId).sandbox_policy)
  const store=rules=>{
    const db=new DatabaseSync(join(home,'state_5.sqlite'))
    try {
      db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY,cwd,project_id,approval_mode,sandbox_policy,archived,rollout_path)')
      const snapshot={...policy,file_system:{...policy.file_system,entries:rules}}
      db.prepare('INSERT OR REPLACE INTO threads VALUES(?,?,?,?,?,?,?)').run(
        threadId,cwd,projectId,'on-request',JSON.stringify(snapshot),0,rollout)
    } finally { db.close() }
  }
  const hook=(turn='first',result='review')=>log(join(cwd,'.codex','trial-events.jsonl'),
    [{turn,tool:'apply_patch',result}])
  const event=(type,turn_id)=>({type:'event_msg',payload:{type,turn_id}})
  const turn=(turn_id,rules=entries)=>[event('task_started',turn_id),{type:'turn_context',payload:{
    turn_id,cwd,active_permission_profile:{id:profile,extends:':workspace'},approval_policy:'on-request',
    approvals_reviewer:'auto_review',file_system_sandbox_policy:{kind:'restricted',entries:rules},
    permission_profile:{...policy,file_system:{...policy.file_system,entries:rules}}
  }}]
  const write=(...records)=>log(rollout,[{type:'session_meta',payload:{id:threadId}},...records])
  const wait=(timeoutMs=50)=>awaitFirstProbe(options,new AbortController().signal,{timeoutMs,intervalMs:2})
  return {store,hook,event,turn,write,wait,entries,visual}
}

test('a first-turn Hook arriving ahead of the rollout and stored desktop permissions waits for both',async t=>{
  const {store,hook,turn,write,wait,entries,visual}=probeFixture(t)
  store(entries.filter(e=>!e.path.path?.startsWith(visual)))
  write()
  hook()
  let ready=false
  const snapshots=(async()=>{
    await delay(10)
    assert.equal(ready,false)
    write(...turn('first'))
    await delay(15)
    assert.equal(ready,false)
    store(entries)
  })()
  const [monitor]=await Promise.all([wait(2000).then(result=>{ ready=true;return result }),snapshots])
  assert.equal(monitor.refresh(),'first')
  assert.equal(monitor.identity.visual,visual)
})

test('a successful second turn cannot substitute for an unsuccessful first probe',async t=>{
  const {store,hook,event,turn,write,wait,entries}=probeFixture(t)
  store(entries)
  hook('second')
  write(...turn('first',entries.slice(0,-1)),event('task_complete','first'),...turn('second'))
  await assert.rejects(wait())
})

test('the Hook verdict cannot compensate for missing stored or effective document protections',async t=>{
  for (const missing of ['stored','effective']) {
    const {store,hook,turn,write,wait,entries}=probeFixture(t)
    const incomplete=entries.slice(0,-1)
    hook()
    store(missing==='stored'?incomplete:entries)
    write(...turn('first',missing==='effective'?incomplete:entries))
    await assert.rejects(wait())
  }
})

test('consistent permissions alone never prove a matching first-turn Hook denial',async t=>{
  const {store,hook,turn,write,wait,entries}=probeFixture(t)
  store(entries)
  write(...turn('first'))
  await assert.rejects(wait())
  hook('first','pass')
  await assert.rejects(wait())
  hook('unrelated')
  await assert.rejects(wait())
})
