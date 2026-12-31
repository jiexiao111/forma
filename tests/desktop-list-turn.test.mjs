import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {readTurn} from '../scripts/desktop-list/turn.mjs'

const thread='test-thread',cwd='/private/tmp/example'
const entries=[{path:{type:'path',path:cwd},access:'write'}]
const profile={id:'sample',extends:':workspace'}
const policy={type:'managed',network:'restricted',file_system:{type:'restricted',entries}}
const header={type:'session_meta',payload:{id:thread}}
const turn=(changes={})=>({type:'turn_context',payload:{
  turn_id:'latest',cwd,active_permission_profile:profile,approval_policy:'on-request',
  approvals_reviewer:'auto_review',permission_profile:policy,
  file_system_sandbox_policy:{kind:'restricted',entries},ignored:'private',...changes
}})

function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'forma-turn-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'sessions','2026','12','31')
  mkdirSync(dir,{recursive:true})
  const path=join(dir,'rollout-'+thread+'.jsonl')
  const db=new DatabaseSync(join(home,'state_5.sqlite'))
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,rollout_path TEXT)')
    db.prepare('INSERT INTO threads VALUES(?,?)').run(thread,path)
  } finally { db.close() }
  const write=(...records)=>writeFileSync(path,records.map(r=>typeof r==='string'?r:JSON.stringify(r)).join('\n')+'\n')
  return {write,path,home,read:()=>readTurn(home,thread)}
}

test('only latest turn fields are returned even with intervening messages',t=>{
  const {write,read}=fixture(t)
  write(header,turn({turn_id:'before'}),turn(),{type:'response_item',payload:'private'})
  assert.deepEqual(read(),{id:'latest',cwd,profile,approval:'on-request',reviewer:'auto_review',policy})
})

test('invalid latest policy or incomplete line cannot fall back to a stale turn or expose text',t=>{
  const {write,read}=fixture(t)
  for (const record of [turn({file_system_sandbox_policy:{kind:'restricted',entries:[]}}),
    turn({approval_policy:null}),turn({active_permission_profile:null}),turn({turn_id:''}),
    turn({permission_profile:{...policy,network:'enabled'}}),'{"private":']) {
    write(header,turn(),record)
    assert.throws(read,/^Error: 无法核实实验会话的最新轮次及权限。$/)
  }
})

test('missing thread, foreign header and symbolic links fail closed',t=>{
  const {write,read,path,home}=fixture(t)
  assert.throws(()=>readTurn(home,'unknown'))
  write({type:'session_meta',payload:{id:'another'}},turn())
  assert.throws(read)
  write(header,turn())
  const other=join(home,'other.jsonl')
  renameSync(path,other)
  symlinkSync(other,path)
  assert.throws(read)
})

test('an earlier completion, interrupted turn or a new start cannot authorize a stale request',t=>{
  const {home,write}=fixture(t)
  const event=(type,turn_id='latest')=>({type:'event_msg',payload:{type,turn_id}})
  const start=event('task_started')
  const live=()=>readTurn(home,thread,{active:true})
  const first=()=>readTurn(home,thread,{first:true})
  write(header,turn({turn_id:'auto-compact-0'}),start,turn())
  assert.equal(live().id,'latest')
  assert.equal(first().id,'latest')
  for (const end of ['task_complete','turn_aborted','task_aborted']) {
    write(header,start,turn(),event(end))
    assert.throws(live)
  }
  for (const lines of [[turn()],[turn(),start],[start,turn({turn_id:'other'})],
    [start,turn(),event('task_started','next')]]) {
    write(header,...lines)
    assert.throws(live)
    assert.throws(first)
  }
  write(header,event('task_started','before'),turn({turn_id:'before'}),event('task_complete','before'),start,turn())
  assert.equal(live().id,'latest')
  assert.throws(first)
})
