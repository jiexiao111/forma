import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {CreationDenied,github,githubRepository} from '../scripts/delivery/github.mjs'

const repo='sample/forma',branch='codex/feature-1',sha='a'.repeat(40)
const origin='https://github.com/'+repo
const input={branch,sha,title:'工程选择',body:'验证结果'}
const url=origin+'/pull/42',open={number:42,url,sha,state:'open'}
const raw={number:42,html_url:url,state:'open',merged_at:null,
  head:{ref:branch,repo:{full_name:repo},sha},base:{ref:'main',repo:{full_name:repo}}}
const mergeSha='b'.repeat(40)
const merged={...raw,state:'closed',merged_at:'2027-01-01T00:00:00Z',merge_commit_sha:mergeSha}

// Every request uses a local stub and explicit synthetic credentials.
function fixture(replies,{env={GH_TOKEN:'mock-token'},cwd}={}) {
  const calls=[]
  const api=github(repo,{env,cwd,fetchImpl:async (uri,options)=>{
    calls.push({url:new URL(uri),...options})
    const reply=replies.shift()
    if (reply instanceof Error) throw reply
    return reply
  }})
  return {calls,api}
}

test('GitHub requires a single repository shared by fetch and push',()=>{
  assert.equal(githubRepository(origin+'.git','git@github.com:Sample/forma'),repo)
  assert.equal(githubRepository('git@github.com:'+repo+'.git',origin+'/'),repo)
  for (const remote of [origin+'2','http://github.com/'+repo,'https://secret@github.com/'+repo,
    'https://github.com.other/'+repo,origin+'#extra',origin+'?secret',origin+'/../else',
    origin+'/child','git@other:'+repo,'https://github.com/sample/..',origin+'\n']) {
    assert.throws(()=>githubRepository(origin,remote),e=>!e.message.includes('secret'))
  }
  assert.throws(()=>github('sample/..'))
})

test('GitHub checks exact identity in all PR states and only creates against main',async()=>{
  const {api,calls}=fixture([Response.json([]),Response.json(raw,{status:201})])
  assert.equal(await api.find(branch),null)
  assert.deepEqual(await api.create(input),open)
  assert.deepEqual(calls.map(c=>c.method),['GET','POST'])
  for (const call of calls) {
    assert.equal(call.url.origin,'https://api.github.com')
    assert.equal(call.url.pathname,'/repos/'+repo+'/pulls')
    assert.equal(call.headers.Authorization,'Bearer mock-token')
    assert.equal(call.redirect,'error')
    assert(call.signal instanceof AbortSignal)
  }
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams),
    {head:'sample:'+branch,base:'main',state:'all',per_page:'2'})
  assert.deepEqual(JSON.parse(calls[1].body),{base:'main',head:branch,title:input.title,body:input.body})
})

test('GitHub verifies merged PRs by number or unique list result without looking up a live branch',async()=>{
  const {api,calls}=fixture([Response.json([merged]),Response.json({...merged,merged:true})])
  const expected={...open,state:'merged',mergeSha}
  assert.deepEqual(await api.find(branch),expected)
  assert.deepEqual(await api.get(branch,42),expected)
  assert.deepEqual(calls.map(c=>c.method),['GET','GET'])
  assert.equal(calls[1].url.href,'https://api.github.com/repos/'+repo+'/pulls/42')
  assert.equal(calls[1].redirect,'error')
  for (const state of ['open','closed']) {
    const item={...raw,state,merge_commit_sha:mergeSha}
    const {api}=fixture([Response.json([item]),Response.json({...item,merged:false})])
    assert.deepEqual(await api.find(branch),{...open,state})
    assert.deepEqual(await api.get(branch,42),{...open,state})
  }
})

test('GitHub refuses incomplete or contradictory merge evidence',async()=>{
  for (const item of [{...merged,state:'open'},{...merged,merged_at:'not-a-date'},
    {...merged,merged:false},{...merged,merged:'true'},{...merged,merged:true,merged_at:null},
    ...[null,undefined,42,'short',mergeSha.toUpperCase()].map(merge_commit_sha=>({...merged,merge_commit_sha}))]) {
    const {api}=fixture([Response.json([item]),Response.json({merged:true,...item})])
    await assert.rejects(api.find(branch))
    await assert.rejects(api.get(branch,42))
  }
  await assert.rejects(fixture([Response.json(merged)]).api.get(branch,42))
})

test('GitHub lookup binds the PR number, head and base and keeps failure details private',async()=>{
  const {api,calls}=fixture([])
  for (const n of ['42','../42',null,0,-1,1.5,Number.MAX_SAFE_INTEGER+1])
    await assert.rejects(api.get(branch,n))
  await assert.rejects(api.get('main',42))
  assert.equal(calls.length,0)
  for (const changed of [{number:43,html_url:origin+'/pull/43'}, {html_url:'https://other.example/pull/42'},
    {head:{...raw.head,ref:'other'}},{head:{...raw.head,sha:'secret'}},{head:{...raw.head,repo:null}},
    {base:{...raw.base,ref:'other'}},{base:{...raw.base,repo:{full_name:'fork/forma'}}}]) {
    const reply=Response.json({...merged,merged:true,...changed})
    await assert.rejects(fixture([reply]).api.get(branch,42),e=>!e.message.includes('secret'))
  }
  for (const reply of [new Response('mock-token',{status:404}),new Error('mock-token')]) {
    const {api,calls}=fixture([reply])
    await assert.rejects(api.get(branch,42),e=>!e.message.includes('mock-token'))
    assert.equal(calls.length,1)
  }
})

test('GitHub rejects branch and repository mismatches, forks and ambiguous results',async()=>{
  const {api,calls}=fixture([])
  for (const bad of ['main','MAIN','',null,'refs/heads/other','feature..x','x.lock','a/b//c','a?head=other']) {
    await assert.rejects(api.find(bad))
    await assert.rejects(api.create({...input,branch:bad}))
  }
  await assert.rejects(api.create({...input,sha:'short'}))
  assert.equal(calls.length,0)
  for (const list of [[raw,raw],{},[null],[{...raw,html_url:'https://other.example/pull/42'}],
    [{...raw,base:{...raw.base,ref:'other'}}],[{...raw,head:{...raw.head,ref:'other'}}],
    [{...raw,head:{...raw.head,repo:{full_name:'fork/forma'}}}],
    [{...raw,base:{...raw.base,repo:null}}]]) {
    await assert.rejects(fixture([Response.json(list)]).api.find(branch))
  }
  for (const item of [{...raw,head:{...raw.head,sha:'b'.repeat(40)}},{...raw,state:'closed'}])
    await assert.rejects(fixture([Response.json(item,{status:201})]).api.create(input))
})

test('ambiguous creation performs one lookup and no second POST, even on a lost response',async()=>{
  for (const result of [new Error('mock timeout'),new Response('',{status:201}),
    new Response('',{status:502}),new Response('',{status:422})]) {
    const {api,calls}=fixture([result,Response.json([raw])])
    assert.deepEqual(await api.create(input),open)
    assert.deepEqual(calls.map(c=>c.method),['POST','GET'])
  }
  for (const reply of [Response.json([]),Response.json([{...raw,head:{...raw.head,sha:'b'.repeat(40)}}]),
    new Error('mock-token')]) {
    const {api,calls}=fixture([new Error('mock-token'),reply])
    await assert.rejects(api.create(input),e=>!e.message.includes('mock-token'))
    assert.deepEqual(calls.map(c=>c.method),['POST','GET'])
  }
})

test('GitHub refuses redirects and never echoes credentials, transport failures or API errors',async()=>{
  for (const status of [302,401,403,404,429]) {
    const {api,calls}=fixture([new Response('secret',{status})],{env:{GITHUB_TOKEN:'secret'}})
    await assert.rejects(api.create(input),e=>!e.message.includes('secret') && (e instanceof CreationDenied)===(status!==302))
    assert.equal(calls.length,1)
    assert.equal(calls[0].headers.Authorization,'Bearer secret')
  }
  const lost=fixture([new Error('timeout'),new Response('',{status:403})])
  await assert.rejects(lost.api.create(input),e=>!(e instanceof CreationDenied))
  const {api,calls}=fixture([],{env:{GH_TOKEN:'bad\nsecret'}})
  await assert.rejects(api.find(branch),e=>!e.message.includes('secret'))
  assert.equal(calls.length,0)
})

test('Git credential lookup is noninteractive and scoped to the GitHub repository',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'forma-credential-stub-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  // PATH contains only this stub, never a real credential helper.
  const env={PATH:cwd}
  writeFileSync(join(cwd,'git'),[
    '#!/bin/sh','set -eu','test "$*" = "-c credential.interactive=false credential fill"',
    'test "$GIT_TERMINAL_PROMPT" = 0','test "$GCM_INTERACTIVE" = never',
    'read -r protocol && test "$protocol" = protocol=https || exit 1',
    'read -r host && test "$host" = host=github.com || exit 1',
    'read -r path && test "$path" = path=sample/forma.git || exit 1',
    'echo mock-secret >&2','test -z "$FAIL" || exit 2',
    'echo "$protocol"','echo "$host"','echo password=mock-secret'
  ].join('\n'),{mode:0o700})
  const {api,calls}=fixture([Response.json([])],{env:{...env,FAIL:''},cwd})
  assert.equal(await api.find(branch),null)
  assert.equal(calls[0].headers.Authorization,'Bearer mock-secret')
  const failed=fixture([],{env:{...env,FAIL:'yes'},cwd})
  await assert.rejects(failed.api.find(branch),e=>!e.message.includes('mock-secret'))
  assert.equal(failed.calls.length,0)
})
