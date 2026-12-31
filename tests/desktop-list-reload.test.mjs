import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {desktopList,prepareProfile} from '../scripts/desktop-list/reload.mjs'

const draft={name:'sub/新稿.md',text:'初稿',create:true}
const file=(path,access='read')=>({path:{type:'path',path},access})
const stop=()=>assert.fail('未核实新轮次的权限就发布了草稿')

function fixture(t,useAsDefault=false) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-probe-')))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const folder=join(cwd,'task'),threadId='sample-thread',profile='forma_trial_sample',projectId='project'
  const opts={cwd,folder,home:cwd,profile,threadId,projectId,extensions:['.md','.txt'],useAsDefault}
  const config=join(cwd,'.codex/config.toml'),target=join(folder,draft.name)
  mkdirSync(join(cwd,'.codex'))
  mkdirSync(join(folder,'sub'),{recursive:true})
  for (const name of ['task/a.MD','task/sub/b.txt','task/code.js','outside.md']) writeFileSync(join(cwd,name),'0')
  const paths=prepareProfile(opts)
  const visual='/Users/example/.codex/visualizations/2026/12/31/'+threadId
  const policy=paths=>({type:'managed',network:'restricted',file_system:{type:'restricted',entries:[
    ...paths.map(p=>file(p)),file(cwd,'write'),file(visual,'write'),
    ...[cwd,visual].flatMap(dir=>['.git','.agents','.codex','.aws'].map(n=>file(dir+'/'+n))),
    ...['root','slash_tmp','tmpdir'].map(kind=>({path:{type:'special',value:{kind}},access:kind==='root'?'read':'write'}))
  ]}})
  const row={id:threadId,cwd,project_id:projectId,archived:0,approval_mode:'on-request',
    sandbox_policy:JSON.stringify(policy(paths))}
  const current={id:'one',cwd,approval:'on-request',profile:{id:profile,extends:':workspace'},
    reviewer:'auto_review',policy:policy(paths)}
  const open=()=>desktopList(opts,{saved:()=>row,turn:()=>current})
  return {open,opts,config,folder,target,paths,policy,row,current}
}

test('scan covers only matching task descendants and refuses foreign configuration or links',t=>{
  const {open,opts,config,folder,paths}=fixture(t)
  assert.deepEqual(paths,[join(folder,'a.MD'),join(folder,'sub/b.txt')])
  const source=readFileSync(config,'utf8')
  assert.ok(source.startsWith('default_permissions = ":workspace"\n'))
  assert.ok(source.includes('":workspace_roots" = { ".git" = "read", ".agents" = "read", ".codex" = "read", ".aws" = "read" }'))
  assert.throws(()=>prepareProfile(opts))
  const monitor=open()
  writeFileSync(config,source+'extra = true\n')
  assert.throws(open)
  assert.throws(monitor.refresh)
  assert.equal(readFileSync(config,'utf8'),source+'extra = true\n')
  writeFileSync(config,source)
  symlinkSync(join(opts.cwd,'outside.md'),join(folder,'link.md'))
  assert.throws(monitor.refresh)
})

test('explicit trial default still requires matching active settings and protected directories',t=>{
  const {config,opts,open,current}=fixture(t,true)
  assert.ok(readFileSync(config,'utf8').startsWith('default_permissions = "'+opts.profile+'"\n'))
  assert.ok(open().refresh())
  current.policy.file_system.entries=current.policy.file_system.entries.filter(e=>!e.path.path?.endsWith('/.aws'))
  assert.throws(open,/权限条目缺失/)
  opts.useAsDefault=false
  assert.throws(open,/专用配置/)
})

test('only a new turn with both persisted and active rules can release a reserved document',async t=>{
  const {open,config,target,paths,policy,row,current,opts}=fixture(t)
  const monitor=open(), sent=[]
  const result=monitor.stage([draft],request=>sent.push(request),{intervalMs:1,timeoutMs:2000})
  assert.ok(readFileSync(config,'utf8').includes(JSON.stringify(target)+' = "read"'))
  assert.equal(existsSync(target),false)
  const required=policy([...paths,target])
  row.sandbox_policy=JSON.stringify(required)
  current.id='two'
  assert.equal(monitor.refresh(),undefined)
  row.sandbox_policy=JSON.stringify(policy(paths))
  current.policy=required
  assert.equal(monitor.refresh(),undefined)
  row.sandbox_policy=JSON.stringify(required)
  current.id='one'
  assert.equal(monitor.refresh(),undefined)
  assert.deepEqual(sent,[])
  current.id='three'
  await result
  assert.deepEqual(sent,[{threadId:opts.threadId,turnId:'three',documents:[draft]}])
})

test('external additions require reloading and previously protected paths cannot disappear',t=>{
  const {open,folder,config,paths,policy,row,current}=fixture(t)
  const monitor=open(), other=join(folder,'sub/other.md')
  writeFileSync(other,'external')
  assert.equal(monitor.refresh(),undefined)
  assert.ok(readFileSync(config,'utf8').includes(JSON.stringify(other)+' = "read"'))
  current.id='two'
  current.policy=policy([...paths,other])
  row.sandbox_policy=JSON.stringify(current.policy)
  assert.equal(monitor.refresh(),'two')
  current.policy=policy(paths)
  assert.throws(monitor.refresh)
  current.policy=policy([...paths,other])
  current.policy.file_system.entries.push(file(join(folder,'code.js')))
  assert.throws(monitor.refresh)
  current.policy=policy([...paths,other])
  row.approval_mode='never'
  assert.throws(monitor.refresh)
})

test('the next turn must follow the last addition, even while an earlier update is pending',t=>{
  const {open,folder,paths,policy,row,current}=fixture(t)
  const monitor=open(),first=join(folder,'first.md'),second=join(folder,'second.md')
  writeFileSync(first,'external')
  assert.equal(monitor.refresh(),undefined)
  current.id='two'
  writeFileSync(second,'external')
  assert.equal(monitor.refresh(),undefined)
  current.policy=policy([...paths,first,second])
  row.sandbox_policy=JSON.stringify(current.policy)
  assert.equal(monitor.refresh(),undefined)
  current.id='three'
  assert.equal(monitor.refresh(),'three')
})

test('persisted and turn-specific non-document permissions must agree from the first check',t=>{
  const {open,current}=fixture(t)
  for (const {path} of current.policy.file_system.entries) {
    if (path.path?.includes('/visualizations/')) path.path=path.path.replace('/31/','/30/')
  }
  assert.throws(open,/权限范围/)
})

test('a mismatched initial profile or an approval change blocks release',async t=>{
  const {open,current,target}=fixture(t)
  const {profile}=current
  current.profile={...profile,id:'foreign'}
  assert.throws(open)
  current.profile=profile
  const monitor=open()
  const pending=monitor.stage([draft],stop,{intervalMs:1,timeoutMs:1000})
  current.reviewer='user'
  await assert.rejects(pending,/权限/)
  assert.equal(existsSync(target),false)
})

test('invalid names, edits, duplicate requests and preempted drafts are not published',async t=>{
  const {open,config,target}=fixture(t)
  const monitor=open(), source=readFileSync(config,'utf8')
  const invalid=['../outside.md','*.md','sub/b.txt','other.js'].map(name=>[{...draft,name}])
  for (const drafts of [[{...draft,create:false}],[draft,draft],...invalid]) {
    await assert.rejects(monitor.stage(drafts,stop,{timeoutMs:0}))
    assert.equal(readFileSync(config,'utf8'),source)
  }
  const waiting=monitor.stage([draft],stop,{intervalMs:1,timeoutMs:1000})
  writeFileSync(target,'external')
  await assert.rejects(waiting,/占用/)
  assert.equal(readFileSync(target,'utf8'),'external')
})

test('timeout, concurrent staging and cancellation leave no file and release the staging lock',async t=>{
  const {open,target}=fixture(t)
  const monitor=open(),controller=new AbortController()
  const waiting=monitor.stage([draft],stop,{signal:controller.signal})
  await assert.rejects(monitor.stage([draft],stop,{timeoutMs:0}),/一次/)
  controller.abort()
  await assert.rejects(waiting,{name:'AbortError'})
  await assert.rejects(monitor.stage([draft],stop,{timeoutMs:0}),/超时/)
  assert.equal(existsSync(target),false)
})

test('a timed out reservation can be retried once a later turn has loaded it',async t=>{
  const {open,config,target,paths,policy,row,current}=fixture(t)
  const monitor=open(),sent=[]
  await assert.rejects(monitor.stage([draft],stop,{timeoutMs:5,intervalMs:1}),/超时/)
  assert.equal(existsSync(target),false)
  const registered=readFileSync(config,'utf8')
  assert.ok(registered.includes(JSON.stringify(target)))
  current.id='two'
  current.policy=policy([...paths,target])
  row.sandbox_policy=JSON.stringify(current.policy)
  await monitor.stage([draft],request=>sent.push(request))
  assert.equal(sent.length,1)
  assert.equal(readFileSync(config,'utf8'),registered)
})
