import test from 'node:test'
import assert from 'node:assert/strict'
import {comparePermissions} from '../scripts/desktop-list/compare.mjs'

const cwd='/private/tmp/forma-compare', visual=cwd+'-visual'
const a=cwd+'/task/a.md', b=cwd+'/task/sub/b.md'
const file=(path,access='read')=>({path:{type:'path',path},access})
const special=(kind,access)=>({path:{type:'special',value:{kind}},access})
const roots=[special('root','read'),special('tmpdir','write'),special('slash_tmp','write'),
  file(cwd,'write'),file(visual,'write')]
const hidden=[cwd,visual].flatMap(dir=>['.git','.agents','.codex','.aws'].map(name=>({
  ...file(dir+'/'+name),missing_path_behavior:'skip'
})))
const base=[...roots,...hidden]
const turn=(entries,overrides={})=>({id:'later',cwd,approval:'on-request',reviewer:'auto_review',
  profile:{id:':workspace'},policy:{type:'managed',network:'restricted',file_system:{type:'restricted',entries}},
  ...overrides})
const before=turn(base,{id:'first'}), profile={id:'trial',extends:':workspace'}
const same={same:true,missing:[],extra:[]}

test('equivalent recorded permissions can be reordered or come from different profiles',()=>{
  assert.deepEqual(comparePermissions(before,turn([...base].reverse()),[]),same)
  const after=turn([file(a),...base,file(b)],{profile})
  assert.deepEqual(comparePermissions(before,after,[b,a]),same)
  assert.deepEqual(comparePermissions(turn([...base,file(a)],{id:'first'}),after,[a,b]),same)
})

test('inheriting a name or restoring read without skip cannot preserve the eight directory rules',()=>{
  const reads=hidden.map(entry=>file(entry.path.path))
  for (const extra of [[],reads]) {
    const after=turn([...roots,file(a),...extra],{profile})
    assert.deepEqual(comparePermissions(before,after,[a]),{same:false,missing:hidden,extra})
  }
})

test('all requested paths must be read-only and all other entries must match exactly',()=>{
  for (const extra of [[],[file(a,'write')],[file(a,'deny')],[{...file(a),missing_path_behavior:'skip'}]]) {
    assert.deepEqual(comparePermissions(before,turn([...base,...extra]),[a]),
      {same:false,missing:[file(a)],extra})
  }
  const replacement=file(visual,'read')
  const changed=base.map(e=>e===roots.at(-1)?replacement:e)
  assert.deepEqual(comparePermissions(before,turn([...changed,file(a),file(b)]),[a]),
    {same:false,missing:[roots.at(-1)],extra:[replacement,file(b)]})
  assert.throws(()=>comparePermissions(turn([...base,file(a,'write')],{id:'first'}),turn(base),[a]))
})

test('duplicates and conflicts cannot disappear when comparing unordered entries',()=>{
  for (const entry of [file(a),file(a,'write'),hidden[0],roots[0]]) {
    assert.deepEqual(comparePermissions(before,turn([...base,file(a),entry]),[a]),
      {same:false,missing:[],extra:[entry]})
  }
  assert.throws(()=>comparePermissions(turn([...base,roots[0]],{id:'first'}),turn(base),[]))
  assert.throws(()=>comparePermissions(before,turn([...base,file(a)]),[a,a]))
})

test('a target must be an explicit normalized path inside the recorded working directory',()=>{
  for (const path of ['a.md',cwd,visual+'/a.md',cwd+'/../a.md',cwd+'/task/./a.md',cwd+'/task/*.md',a+'\0']) {
    assert.throws(()=>comparePermissions(before,turn([...base,file(path)]),[path]))
  }
})

test('a new turn must retain the working directory, approval policy, reviewer and sandbox',()=>{
  for (const changes of [{id:before.id},{cwd:visual},{approval:'never'},{reviewer:'user'},
    {policy:{...before.policy,network:'enabled'}},{policy:{...before.policy,type:'disabled'}},
    {policy:{...before.policy,file_system:{type:'unrestricted',entries:base}}}]) {
    assert.throws(()=>comparePermissions(before,turn(base,changes),[]))
  }
})
