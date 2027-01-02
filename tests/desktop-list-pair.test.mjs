import test from 'node:test'
import assert from './workbench-assert.mjs'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {preparePair,desktopList,startupPaths} from '../scripts/desktop-list/reload.mjs'
import {checkPatch} from '../scripts/desktop-list/patch-hook.mjs'
import {reviewGateway} from '../scripts/desktop-list/channel.mjs'
import {Workbench} from '../service/workbench.mjs'

const names=['当前.md','sub/同名.MARKDOWN']
const file=(path,access='read')=>({path:{type:'path',path},access})

function fixture(t) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-probe-')))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const config=join(cwd,'.codex/config.toml')
  mkdirSync(join(cwd,'.codex'))
  for (const task of ['task-A','task-B']) {
    mkdirSync(join(cwd,task,'sub'),{recursive:true})
    for (const name of [...names,'code.js']) writeFileSync(join(cwd,task,name),task)
  }
  const {A,B}=preparePair(cwd)
  assert.notEqual(A.profile,B.profile)
  const source=()=>readFileSync(config,'utf8')
  function session(key,opts) {
    const {folder,profile}=opts
    assert.equal(folder,join(cwd,'task-'+key))
    const threadId='sample-'+key,projectId='one-project'
    const visual='/Users/example/.codex/visualizations/2026/12/31/'+threadId
    const paths=names.map(name=>join(folder,name)).sort()
    assert.deepEqual(startupPaths(opts),paths)
    const policy=list=>({type:'managed',network:'restricted',file_system:{type:'restricted',entries:[
      ...list.map(p=>file(p)),file(cwd,'write'),file(visual,'write'),
      ...[cwd,visual].flatMap(dir=>['.git','.agents','.codex','.aws'].map(n=>file(join(dir,n)))),
      ...['root','slash_tmp','tmpdir'].map(kind=>({path:{type:'special',value:{kind}},access:kind==='root'?'read':'write'}))
    ]}})
    const row={id:threadId,cwd,project_id:projectId,archived:0,approval_mode:'on-request',
      sandbox_policy:JSON.stringify(policy(paths))}
    const turn={id:key+'1',cwd,approval:'on-request',reviewer:'auto_review',
      profile:{id:profile,extends:':workspace'},policy:policy(paths)}
    const {refresh}=desktopList({...opts,threadId,projectId,home:cwd},{saved:()=>row,turn:()=>turn})
    function add(name) {
      const path=join(folder,name)
      writeFileSync(path,key)
      paths.push(path)
    }
    function load(id,list=paths) {
      turn.id=key+id
      turn.policy=policy(list)
      row.sandbox_policy=JSON.stringify(turn.policy)
    }
    function checkRules() {
      const section=source().split('[permissions.'+profile+'.filesystem]\n')[1].split('\n[')[0]
      const actual=section.split('\n').filter(line=>line.startsWith('"/'))
      assert.deepEqual(actual.sort(),paths.map(p=>JSON.stringify(p)+' = "read"').sort())
    }
    return {paths,refresh,add,load,checkRules}
  }
  return {cwd,config,source,a:session('A',A),b:session('B',B)}
}

test('alternating additions preserve the peer profile and each requires its own next turn',t=>{
  const {a,b,source}=fixture(t)
  assert.match(source(),/^default_permissions = ":workspace"\n/)
  a.add('sub/新稿.md')
  assert.equal(a.refresh(),undefined)
  assert.equal(b.refresh(),'B1')
  a.checkRules()
  b.checkRules()
  b.add('sub/新稿.md')
  assert.equal(b.refresh(),undefined)
  assert.equal(a.refresh(),undefined)
  a.load(2)
  assert.equal(a.refresh(),'A2')
  assert.equal(b.refresh(),undefined)
  b.load(2)
  assert.equal(b.refresh(),'B2')
  b.add('追加.md')
  assert.equal(b.refresh(),undefined)
  assert.equal(a.refresh(),'A2')
  a.add('sub/另一篇.md')
  assert.equal(a.refresh(),undefined)
  a.checkRules()
  b.checkRules()
  b.load(3)
  a.load(3)
  assert.equal(b.refresh(),'B3')
  assert.equal(a.refresh(),'A3')
})

test('the same relative name from the peer task cannot satisfy a pending path',t=>{
  const {a,b}=fixture(t)
  a.add('同名.md')
  b.add('同名.md')
  assert.equal(a.refresh(),undefined)
  assert.equal(b.refresh(),undefined)
  a.load(2,[...a.paths.slice(0,-1),b.paths.at(-1)])
  b.load(2)
  assert.throws(a.refresh)
  assert.equal(b.refresh(),'B2')
})

test('a foreign edit to the shared configuration stops both writers without overwriting it',t=>{
  const {a,b,source,config}=fixture(t)
  const changed=source().replace('":workspace"','":read-only"')
  writeFileSync(config,changed)
  a.add('A.md')
  b.add('B.md')
  assert.throws(a.refresh)
  assert.throws(b.refresh)
  assert.equal(source(),changed)
})

test('the patch hook applies the selected task boundary to same-name files and moves',t=>{
  const {cwd}=fixture(t)
  for (const [task,peer] of [['task-A','task-B'],['task-B','task-A']]) {
    const thread='thread-'+task
    const check=body=>checkPatch({cwd,session_id:thread,hook_event_name:'PreToolUse',tool_name:'apply_patch',
      tool_input:{command:'*** Begin Patch\n'+body+'\n*** End Patch'}},cwd,thread,task)
    const patch=path=>'*** Update File: '+path+'\n@@\n-before\n+after'
    assert.equal(check(patch(task+'/sub/同名.MARKDOWN')),'review')
    assert.equal(check(patch(peer+'/sub/同名.MARKDOWN')),'pass')
    assert.equal(check(patch(task+'-other/当前.md')),'pass')
    assert.equal(check(patch(task+'/code.js')),'pass')
    assert.equal(check('*** Add File: '+task+'/新稿.md\n+draft'),'review')
    assert.equal(check('*** Update File: '+peer+'/当前.md\n*** Move to: '+task+'/迁入.md\n@@\n-x\n+y'),'review')
  }
})

test('replacing B with a same-name directory invalidates only the old B monitor',t=>{
  const {cwd,a,b,source}=fixture(t)
  const before=source(),folder=join(cwd,'task-B')
  renameSync(folder,folder+'-old')
  mkdirSync(join(folder,'sub'),{recursive:true})
  for (const name of names) writeFileSync(join(folder,name),'replacement')
  assert.throws(b.refresh)
  assert.equal(a.refresh(),'A1')
  assert.equal(source(),before)
})

test('concurrent gateways in one workbench keep same-name drafts, batches and decisions isolated',async t=>{
  const {cwd}=fixture(t)
  const ids=new Set()
  let checking=0,peak=0
  const app=new Workbench({home:join(cwd,'service'),bridge:{
    async checkOrdinary(id){
      assert.ok(ids.has(id))
      peak=Math.max(peak,++checking)
      await Promise.resolve()
      checking--
    },
    async ordinaryProject(){},
    async rebind(request,commit){ commit() },
    async close(){}
  }})
  const old=names[1],draft='sub/新稿.md'
  async function bind(task) {
    const threadId=randomUUID(),folder=join(cwd,task)
    ids.add(threadId)
    const current=app.library.open({path:join(folder,names[0])},threadId)
    app.library.select(current,{folder,activeId:current.id,members:[current.id]})
    await app.fromThread({action:'open',threadId})
    const view=app.current,documentId=current.id
    const {scope}=await app.fromThread({action:'documents',threadId})
    const gateway=reviewGateway({app,threadId,folder,scope,view,verify:()=>true})
    const call=(action,body)=>gateway({action,threadId,scope,...body})
    const {version,text}=await call('read',{names:[old]})
    assert.equal(text,task)
    const documents=[
      {name:old,version,edits:[{before:text,after:text+'修订'}]},
      {name:draft,create:true,text:task+'新稿'}
    ]
    const submit=(given=scope)=>call('batch',{scope:given,documents})
    const review=async()=>{
      const {documents}=await app.request(view,'taskreview',{documentId})
      // Opening a review may change file recency. Compare by stable document ID.
      return documents.sort((x,y)=>x.id.localeCompare(y.id))
    }
    const disk=()=>[old,draft].map(name=>readFileSync(join(folder,name),'utf8'))
    return {threadId,scope,submit,review,disk,view,documentId}
  }
  try {
    const a=await bind('task-A'),b=await bind('task-B')
    assert.notEqual(a.scope,b.scope)
    await assert.rejects(a.submit(b.scope))
    await assert.rejects(b.submit(a.scope))
    assert.deepEqual(await Promise.all([a.review(),b.review()]),[[],[]])
    peak=0
    const results=await Promise.all([a.submit(),b.submit()])
    assert.equal(peak,2)
    for (const result of results) assert.deepEqual(result.documents.map(d=>d.added),[1,1])
    assert.equal(app.current,b.view)
    const [first,second]=await Promise.all([a.review(),b.review()])
    for (const [side,docs,task] of [[a,first,'task-A'],[b,second,'task-B']]) {
      assert.deepEqual(side.disk(),[task,''])
      assert.deepEqual(docs.map(d=>d.name).sort(),[old,draft].sort())
      for (const {id,items,name} of docs) {
        assert.equal(items.length,1)
        assert.equal(items[0].after,task+(name===old?'修订':'新稿'))
        assert.ok(items[0].batch)
        assert.equal(items[0].batch,docs[0].items[0].batch)
        assert.equal(app.library.opened.get(id).data.pending[0].author,side.threadId)
      }
    }
    assert.notEqual(first[0].items[0].batch,second[0].items[0].batch)
    const selection=first.map(({id,name,version,items})=>({id,name,version,ids:items.map(i=>i.id)}))
    const result=await app.request(a.view,'taskdecide',{
      documentId:a.documentId,scope:a.scope,decision:'accept',selection
    })
    assert.deepEqual(result,{processed:2,skipped:0,failed:[]})
    assert.deepEqual(a.disk(),['task-A修订','task-A新稿'])
    assert.deepEqual(await a.review(),[])
    assert.deepEqual(b.disk(),['task-B',''])
    assert.deepEqual(await b.review(),second)
  } finally { await app.close() }
})
