import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {checkedPolicy,readPolicy} from '../scripts/desktop-list/policy.mjs'

const threadId='11111111-2222-4333-8444-555555555555', projectId='test-project'
const cwd='/private/tmp/forma-sample', a=cwd+'/a.md', b=cwd+'/sub/b.md', c=cwd+'/c.md'
const visual='/Users/example/.codex/visualizations/2026/12/31/'+threadId
const file=(path,access='read')=>({path:{type:'path',path},access})
const common=[
  {path:{type:'special',value:{kind:'root'}},access:'read'},
  {path:{type:'special',value:{kind:'slash_tmp'}},access:'write'},
  {path:{type:'special',value:{kind:'tmpdir'}},access:'write'},
  ...[cwd,visual].flatMap(dir=>['.git','.agents','.codex','.aws'].map(n=>file(dir+'/'+n))),
  file(cwd,'write'),file(visual,'write')
]
const row=(entries,overrides={})=>({id:threadId,cwd,project_id:projectId,approval_mode:'on-request',
  sandbox_policy:JSON.stringify({type:'managed',network:'restricted',file_system:{type:'restricted',entries}}),
  archived:0,...overrides})
const options=(paths,baseline)=>({threadId,cwd,projectId,paths,baseline})

test('desktop policy reads only the requested fields from a temporary database by exact ID',t=>{
  const home=mkdtempSync(join(tmpdir(),'forma-desktop-list-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  assert.throws(()=>readPolicy(home,threadId))
  const db=new DatabaseSync(join(home,'state_5.sqlite'))
  const expected=row([...common,file(a)])
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY,cwd,project_id,approval_mode,sandbox_policy,archived,title)')
    const put=db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)')
    put.run(...Object.values({...expected,id:'other'}),'unrelated')
    put.run(...Object.values(expected),'not requested')
  } finally { db.close() }
  assert.equal(readPolicy(home,"' OR 1=1 --"),undefined)
  const actual=readPolicy(home,threadId)
  assert.deepEqual({...actual},expected)
  assert.ok(checkedPolicy(actual,options([a])))
})

test('only pending additions can wait, previously protected paths cannot be removed',()=>{
  const paths=[a], initial=row([file(a),...common])
  const baseline=checkedPolicy(initial,options(paths))
  paths.push(b,c)
  assert.equal(checkedPolicy(initial,options(paths,baseline)),null)
  assert.equal(checkedPolicy(row([...common,file(a),file(c)]),options(paths,baseline)),null)
  assert.throws(()=>checkedPolicy(row([...common,file(b)]),options(paths,baseline)))
  assert.throws(()=>checkedPolicy(row([...common,file(b)]),options([b],baseline)))
  const complete=[...common,file(b),file(a),file(c)]
  const next=checkedPolicy(row(complete),options(paths,baseline))
  assert.deepEqual(checkedPolicy(row(complete.reverse()),options([c,b,a],next)),next)
  assert.throws(()=>checkedPolicy(initial,options(paths,next)))
})

test('identity, approval, network and all non-target rules must remain intact while waiting',()=>{
  const baseline=checkedPolicy(row(common),options([]))
  const wait=options([a],baseline)
  assert.equal(checkedPolicy(row(common),wait),null)
  assert.throws(()=>checkedPolicy(undefined,wait))
  for (const overrides of [{id:'other'},{cwd:'/tmp'},{project_id:null},{archived:1},
    {approval_mode:'never'},{sandbox_policy:'invalid'},{sandbox_policy:'{}'},
    {sandbox_policy:Buffer.from(row(common).sandbox_policy)},
    {sandbox_policy:row(common).sandbox_policy.replace('restricted','enabled')}]) {
    assert.throws(()=>checkedPolicy(row(common,overrides),wait))
  }
  for (const rule of common) {
    const rest=common.filter(e=>e!==rule)
    assert.throws(()=>checkedPolicy(row(rest),wait))
    assert.throws(()=>checkedPolicy(row([...common,rule]),wait))
  }
  const base=common.slice(0,-1)
  for (const path of [visual+'/extra',visual.replace(threadId,'other'),visual.replace('/31/','/30/')]) {
    assert.throws(()=>checkedPolicy(row([...base,file(path,'write')]),wait))
  }
  assert.throws(()=>checkedPolicy(row(common,{project_id:'other'}),{...wait,projectId:'other'}))
})

test('conflicting or unexpected permissions and paths never count as protected',()=>{
  for (const extra of [file(a),file(a,'write'),file(a+'/child','write'),file(cwd+'/sub','write'),
    file(c),file(b,'deny'),{...file(b),unknown:true}]) {
    assert.throws(()=>checkedPolicy(row([...common,file(a),extra]),options([a,b])))
  }
  for (const paths of [[a,a],['./a.md'],[cwd],[cwd+'2/a.md'],[cwd+'/../a.md']]) {
    assert.throws(()=>checkedPolicy(row(common),options(paths)))
  }
  const parent='/Users/example', target=parent+'/.codex'
  const overlapping=[...common.slice(0,3),file(parent,'write'),file(visual,'write'),file(target)]
  assert.throws(()=>checkedPolicy(row(overlapping,{cwd:parent}),{...options([target]),cwd:parent}))
})
