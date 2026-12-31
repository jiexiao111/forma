import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkPatch,response} from '../scripts/desktop-list/patch-hook.mjs'
import {prepareHook,setTrialBinding} from '../scripts/desktop-list/preload.mjs'

const thread='11111111-2222-4333-8444-555555555555'
const draft='*** Add File: task/sub/新稿.md\n+初稿'
const edit=path=>'*** Update File: '+path+'\n@@\n-初稿\n+修改'
const move=(from,to)=>'*** Update File: '+from+'\n*** Move to: '+to+'\n@@\n-初稿\n+修改'

function fixture(t) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-probe-')))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  mkdirSync(join(cwd,'task/sub'),{recursive:true})
  for (const path of ['task/原稿.MD','task/note.txt','outside.md']) writeFileSync(join(cwd,path),'初稿\n')
  const event=(body,extra={})=>({cwd,hook_event_name:'PreToolUse',tool_name:'apply_patch',
    session_id:thread,turn_id:'one',tool_input:{command:'*** Begin Patch\n'+body+'\n*** End Patch'},...extra})
  return {cwd,event,check:(...args)=>checkPatch(event(...args),cwd,thread)}
}

test('review covers creation, later edits, deletion, mixed patches and both ends of a move',t=>{
  const {cwd,check}=fixture(t)
  assert.equal(check(draft),'review')
  const created=join(cwd,'task/sub/新稿.md')
  writeFileSync(created,'初稿\n')
  for (const body of [edit(created),edit('task/原稿.MD'),'*** Delete File: task/原稿.MD',
    edit('task/note.txt')+'\n'+draft,move('task/原稿.MD','outside.txt'),move('outside.md','task/sub/in.markdown')]) {
    assert.equal(check(body),'review',body)
  }
  assert.equal(response('review').hookSpecificOutput.permissionDecision,'deny')
})

test('ordinary files and unrelated events leave Codex approval unchanged',t=>{
  const {check}=fixture(t)
  for (const path of ['task/note.txt','task/sub/code.js','task/sub/file.md.bak','outside.md']) {
    assert.equal(check(edit(path)),'pass')
  }
  for (const extra of [{session_id:'other'},{cwd:'other'},{hook_event_name:'PostToolUse'},{tool_name:'Bash'}]) {
    assert.equal(check(draft,extra),'unrelated')
  }
  for (const result of ['pass','unrelated']) assert.deepEqual(response(result),{})
})

test('unrecognized patch input fails closed',t=>{
  const {check}=fixture(t)
  for (const tool_input of [null,{}, {command:draft}]) assert.equal(check(draft,{tool_input}),'unknown')
  for (const body of ['',edit('task/note.txt')+'\n*** Unknown: task/x.md']) assert.equal(check(body),'unknown')
  assert.equal(response('unknown').hookSpecificOutput.permissionDecision,'deny')
})

test('temporary hook CLI denies ambiguous paths and logs only matching turn, tool and verdict',t=>{
  const {cwd,event}=fixture(t)
  const dir=join(cwd,'.codex'),script=join(dir,'patch-hook.mjs')
  mkdirSync(dir)
  copyFileSync(new URL('../scripts/desktop-list/patch-hook.mjs',import.meta.url),script)
  symlinkSync(join(cwd,'task/原稿.MD'),join(cwd,'alias.txt'))
  const run=input=>JSON.parse(execFileSync(process.execPath,[script,thread],{cwd,env:{},input:JSON.stringify(input)}))
  assert.deepEqual(run(event(draft,{session_id:'other'})),{})
  assert.deepEqual(run(event(draft)),response('review'))
  assert.deepEqual(run(event(edit('task/note.txt'),{turn_id:'two'})),{})
  assert.deepEqual(run(event(edit('alias.txt'))),response('unknown'))
  const lines=readFileSync(join(dir,'trial-events.jsonl'),'utf8').trim().split('\n')
  assert.deepEqual(lines.map(line=>JSON.parse(line)),[
    {turn:'one',tool:'apply_patch',result:'review'},{turn:'two',tool:'apply_patch',result:'pass'}
  ])
})

function preload(t) {
  const {cwd,event}=fixture(t)
  const dir=join(cwd,'.codex'),sourcePath=join(dir,'hooks.json'),script=join(dir,'patch-hook.mjs')
  mkdirSync(dir)
  prepareHook(cwd)
  const definition=readFileSync(sourcePath,'utf8'),code=readFileSync(script,'utf8')
  const command=JSON.parse(definition).hooks.PreToolUse[0].hooks[0].command
  const hook={sourcePath,command,enabled:true,trustStatus:'trusted',eventName:'preToolUse',
    matcher:'^apply_patch$',handlerType:'command',async:false}
  const entry={cwd,errors:[],hooks:[hook]}
  const run=(extra={},patch=draft)=>JSON.parse(execFileSync(process.execPath,[script],
    {cwd,env:{},input:JSON.stringify(event(patch,extra))}))
  return {cwd,entry,hook,run,dir,script,code,sourcePath,definition}
}

test('one preloaded command sees inactive, active, disabled and reactivated trial bindings',t=>{
  const {entry,run,dir,script,code,sourcePath,definition}=preload(t)
  assert.deepEqual(run(),{})
  assert.equal(existsSync(join(dir,'trial-events.jsonl')),false)
  for (const enabled of [false,true,false,true]) {
    setTrialBinding(entry,thread,enabled)
    assert.deepEqual(run(),enabled?response('review'):{})
    assert.deepEqual(run({session_id:'other'}),{})
    assert.deepEqual(run({},edit('task/note.txt')),{})
  }
  const events=readFileSync(join(dir,'trial-events.jsonl'),'utf8').trim().split('\n')
  assert.deepEqual(events.map(line=>JSON.parse(line).result),
    ['inactive','inactive','review','pass','inactive','inactive','review','pass'])
  assert.equal(readFileSync(script,'utf8'),code)
  assert.equal(readFileSync(sourcePath,'utf8'),definition)
  assert.throws(()=>setTrialBinding(entry,thread.replace('1111','aaaa'),false))
  assert.deepEqual(run(),response('review'))
})

test('only a unique trusted synchronous command matching the trial files is eligible',t=>{
  const {cwd,entry,hook,dir,script,sourcePath,definition}=preload(t)
  assert.throws(()=>prepareHook(cwd))
  for (const change of [{trustStatus:'untrusted'},{trustStatus:'modified'},{enabled:false},
    {async:true},{command:'other'},{eventName:'postToolUse'},{matcher:'.*'},{sourcePath:'other'}]) {
    assert.throws(()=>setTrialBinding({...entry,hooks:[{...hook,...change}]},thread,true))
  }
  for (const hooks of [[],[hook,hook]]) assert.throws(()=>setTrialBinding({...entry,hooks},thread,true))
  assert.throws(()=>setTrialBinding({...entry,errors:[{}]},thread,true))
  assert.throws(()=>setTrialBinding(entry,'invalid',true))
  writeFileSync(sourcePath,'{}')
  assert.throws(()=>setTrialBinding(entry,thread,true))
  writeFileSync(sourcePath,definition)
  writeFileSync(script,'changed')
  assert.throws(()=>setTrialBinding(entry,thread,true))
  assert.equal(existsSync(join(dir,'trial-session.json')),false)
})

test('malformed or linked binding fails closed in the trial',t=>{
  const {dir,run}=preload(t)
  const path=join(dir,'trial-session.json')
  writeFileSync(path,JSON.stringify({threadId:thread,enabled:'false'}))
  assert.deepEqual(run(),response('unknown'))
  rmSync(path)
  symlinkSync(join(dir,'hooks.json'),path)
  assert.deepEqual(run(),response('unknown'))
})
