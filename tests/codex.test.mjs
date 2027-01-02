import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { CodexBridge } from '../service/codex.mjs'
import { desktopProjects } from '../service/desktop-projects.mjs'
import { Workbench } from '../service/workbench.mjs'
import { DesktopMoves } from '../service/desktop-move.mjs'
import { bind, openDraft } from './folder-actions.mjs'

const id = '6634f423-2660-4280-9e4c-189de77680ab'

// Exercise the real stdio transport against a small app-server fixture. No
// Codex login, desktop session, model request, or network access is required.
function fixture(t,desktop) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'forma-codex-')))
  const executable = join(dir, 'codex.mjs')
  writeFileSync(executable, `#!/usr/bin/env node
import { createInterface } from 'node:readline'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
const dir = dirname(fileURLToPath(import.meta.url))
let pageRequests=0
for await (const line of createInterface({input:process.stdin})) {
  const { method, id, params:p } = JSON.parse(line)
  const config = JSON.parse(readFileSync(join(dir,'config.json')))
  const thread = {id:'${id}',cwd:dir,threadSource:'forma-doc',ephemeral:false,...config.thread}
  const auth = {account:config.loggedOut?null:{type:'chatgpt'},requiresOpenaiAuth:true}
  const session = {thread, approvalPolicy:config.policy??'never', sandbox:{type:config.sandbox??'readOnly'},
    runtimeWorkspaceRoots:config.roots??p?.runtimeWorkspaceRoots}
  appendFileSync(join(dir,'requests.log'),JSON.stringify({method,p})+'\\n')
  if (config.disconnect===method) process.exit(0)
  if (id===undefined) continue
  let result = {}
  if (method==='account/read') result=auth
  else if (method==='accountSession/list') result=config.accounts
  else if (method==='project/list') result=config.pages[Number(p.cursor??0)]
  else if (method==='thread/list') result=config[p.archived?'archived':'active']?.[Number(p.cursor??0)] ?? {data:[]}
  else if (method==='thread/read') result={thread}
  else if (method==='thread/unarchive') result={thread}
  else if (method==='thread/resume') result={...session,thread:{...thread,...config.onResume}}
  else if (method==='thread/start') result=session
  else if (config.movable && ['thread/settings/update','thread/metadata/update'].includes(method)) {
    if (p.cwd) thread.cwd=p.cwd
    else thread.projectId=p.projectId || null
    // Persist across the writer and the independent verification reader.
    // A failed reply here simulates a disconnect after a successful write.
    writeFileSync(join(dir,'config.json'),JSON.stringify({...config,thread}))
    result={thread}
  }
  else if (method==='thread/turns/list'){
    const turns=config.turns||[]
    const page=Number(p.cursor??0)
    result={data:turns.slice(page,page+2),nextCursor:page+2 < turns.length?String(page+2):null}
    if (config.repeatedCursor && ++pageRequests<4) result.nextCursor='0'
  }
  if (config.fail===method) console.log(JSON.stringify({id,error:{message:config.error,code:-32603}}))
  else console.log(JSON.stringify({id,result}))
}`)
  chmodSync(executable, 0o700)
  const config = data => writeFileSync(join(dir, 'config.json'), JSON.stringify(data))
  const calls = () => readFileSync(join(dir, 'requests.log'), 'utf8').trim().split('\n').map(JSON.parse)
  config({})
  const client = new CodexBridge({ executable,desktop,codexHome:dir,projectLabels:ids=>desktopProjects(ids,dir) })
  t.after(async () => {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, config, client, calls, executable }
}

function turn(n, status = 'completed') {
  return {
    id: 'turn-' + n, status, startedAt: 10, completedAt: 11,
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: '改稿' + n }] },
      { type: 'agentMessage', phase: 'commentary', text: '处理中' },
      { type: 'agentMessage', phase: 'final_answer', text: '改好了' + n }
    ]
  }
}

test('archive and unarchive target one visible chat without resuming or changing its permissions',async t=>{
  const {client,config,calls}=fixture(t)
  config({active:[{data:[{id}]}]})
  await client.setArchived(id,true)
  config({archived:[{data:[{id}]}]})
  await client.setArchived(id,true) // a second window already archived it
  await client.setArchived(id,false)
  const requests=calls()
  assert.deepEqual(requests.filter(r=>['thread/archive','thread/unarchive'].includes(r.method)),[
    {method:'thread/archive',p:{threadId:id}},{method:'thread/unarchive',p:{threadId:id}}
  ])
  for (const {p} of requests.filter(r=>r.method==='thread/list')) {
    assert.deepEqual(p.includedThreadIds,[id])
    assert.equal(p.currentAccountOnly,true)
  }
  assert(!requests.some(r=>['thread/start','thread/resume','turn/start','thread/settings/update'].includes(r.method)))
})

test('archive rejects unknown and busy threads and reports an unsuccessful change',async t=>{
  const {client,config,calls}=fixture(t)
  await assert.rejects(client.setArchived(id,true),/核对会话状态/)
  config({active:[{data:[{id,status:{type:'active'}}]}]})
  await assert.rejects(client.setArchived(id,true),/正在处理/)
  config({active:[{data:[{id}]}],turns:[turn(1,'inProgress')]})
  await assert.rejects(client.setArchived(id,true),/正在处理/)
  assert(!calls().some(r=>r.method==='thread/archive'))
  config({active:[{data:[{id}]}],fail:'thread/archive'})
  await assert.rejects(client.setArchived(id,true))
})

test('session labels follow independent renames and project changes without reading turns or resuming',async t=>{
  const {client,config,calls,dir}=fixture(t)
  const sessions=[{id,project:{id:'first',path:dir}},{id:id.slice(0,-1)+'2',kind:'ordinary'}]
  const pages=[{data:[{id:'first',name:'写作',roots:[{path:dir}]}],nextCursor:'1'},
    {data:[{id:'next',name:'面试',roots:[{path:dir}]}]}]
  const label=async (name,projectId,options={})=>{
    config({pages,thread:{name,projectId,preview:'不要显示正文',turns:[turn(1)]},...options})
    const [first,other]=await client.sessionLabels(sessions)
    assert.equal(other.title,undefined)
    return JSON.parse(JSON.stringify(first))
  }
  assert.deepEqual(await label('初稿','first'),{id,title:'初稿',project:'写作'})
  assert.deepEqual(await label('终稿','first'),{id,title:'终稿',project:'写作'})
  assert.deepEqual(await label('终稿','next'),{id,title:'终稿',project:'面试'})
  pages[1].data[0].name='求职'
  assert.deepEqual(await label('终稿','next'),{id,title:'终稿',project:'求职'})
  assert.deepEqual(await label('终稿',null),{id,title:'终稿',project:null})
  assert.deepEqual(await label('终稿',undefined),{id,title:'终稿'})
  assert.deepEqual(await label('   ','next'),{id,project:'求职'})
  assert.deepEqual(await label('标题','first',{fail:'project/list'}),{id,title:'标题'})
  assert.deepEqual(await label('不可见','first',{fail:'thread/read'}),{id})
  assert(calls().every(x=>['initialize','initialized','thread/read','thread/list','project/list'].includes(x.method)))
  assert(calls().filter(x=>x.method==='thread/read').every(x=>x.p.includeTurns===false))
})

test('session labels identify archived and active bindings without exposing unrelated chats or guessing unknown states',async t=>{
  const {client,config,calls}=fixture(t)
  const active=id.slice(0,-1)+'1', unknown=id.slice(0,-1)+'2', foreign=id.slice(0,-1)+'3'
  const sessions=[{id},{id:active},{id:unknown}]
  config({archived:[{data:[{id:foreign}],nextCursor:'1'},
    {data:[{id,name:'旧稿',projectId:null,preview:'正文'}]}],
    active:[{data:[{id:active,name:'修订',projectId:null}]}]})
  const labels=await client.sessionLabels(sessions)
  assert.deepEqual(labels[0],{id,title:'旧稿',project:null,archived:true})
  assert.deepEqual(labels[1],{id:active,title:'修订',project:null,archived:false})
  assert.equal(labels[2].archived,undefined)
  const lists=calls().filter(c=>c.method==='thread/list')
  assert.deepEqual(lists.map(c=>c.p.includedThreadIds),[[id,active,unknown],[id,active,unknown],[active,unknown]])
  config({active:[{data:[{id,name:'已恢复',projectId:null}]}]})
  assert.deepEqual(await client.sessionLabels([{id}]),[{id,title:'已恢复',project:null,archived:false}])
  config({fail:'thread/list',thread:{name:'仍有名称',projectId:null}})
  assert.deepEqual(await client.sessionLabels([{id}]),[{id,title:'仍有名称',project:null}])
})

test('a desktop move overrides stale RPC metadata, including leaving a project',
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {client,config,dir}=fixture(t)
  const db=join(dir,'.codex-global-state.sqlite')
  const sql=input=>execFileSync('/usr/bin/sqlite3',['-init','/dev/null',db],{input})
  sql('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope,key));')
  const set=(key,value)=>sql("REPLACE INTO settings VALUES('global','"+key+"','"+JSON.stringify(value)+"');")
  config({thread:{name:'同一个标题',projectId:'stale'},pages:[{data:[
    {id:'stale',name:'旧工程',roots:[{path:dir}]}
  ]}]})
  const current=async()=>(await client.sessionLabels([{id}]))[0].project
  assert.equal(await current(),'旧工程')
  set('local-projects',{a:{name:'写作'},b:{name:'面试'}})
  const assign=projectId=>set('thread-project-assignments',{[id]:{projectKind:'local',projectId}})
  assign('a')
  assert.equal(await current(),'写作')
  assign('b')
  assert.equal(await current(),'面试')
  set('local-projects',{b:{name:'复试'}})
  assert.equal(await current(),'复试')
  set('projectless-thread-ids',[id])
  assert.equal(await current(),null)
  assert.equal((await desktopProjects([id.slice(0,-1)+'2'],dir)).size,0)
})

test('picker searches paged current-account titles and rechecks an exact ID using only metadata',async t=>{
  const {client,config,calls,dir}=fixture(t)
  const second=id.slice(0,-1)+'1'
  const thread={id,name:'  面试\n简历 ',createdAt:1710000000,projectId:'a',ephemeral:false,
    cwd:dir,path:dir,preview:'私密正文',turns:[turn(1)],threadSource:'desktop'}
  const other={...thread,id:second,projectId:null,name:null,threadSource:'forma-doc'}
  const invalid=[{id:'bad'},{parentThreadId:id},{attachedToThreadId:id},{ephemeral:true},
    {source:{subAgent:'review'}},{threadSource:'forma-doc',forkedFromId:id}]
  config({pages:[{data:[{id:'a',name:'求职',roots:[{path:dir}]}]}],
    active:[{data:[thread,...invalid.map(props=>({...thread,id:second,...props}))],nextCursor:'1'},
      {data:[other]}]})
  const page=await client.listThreads({query:' 面试 '})
  assert.deepEqual(page,{nextCursor:'1',threads:[
    {id,title:'面试 简历',createdAt:1710000000000,project:'求职',kind:'ordinary'}
  ]})
  assert.deepEqual(await client.listThreads({cursor:page.nextCursor}),{nextCursor:null,threads:[
    {id:second,title:'',createdAt:1710000000000,project:null,kind:'readonly'}
  ]})
  assert.deepEqual((await client.listThreads({threadId:id})).threads,page.threads)
  assert.deepEqual((await client.listThreads({threadId:second})).threads,[])
  for (const threadId of [null,'oops',[id]]) await assert.rejects(client.listThreads({threadId}),/编号/)
  const requests=calls().filter(c=>c.method==='thread/list').map(c=>c.p)
  assert.deepEqual(requests.map(p=>[p.searchTerm,p.cursor,p.includedThreadIds]),[
    ['面试',undefined,undefined],[undefined,'1',undefined],
    [undefined,undefined,[id]],[undefined,undefined,[second]]
  ])
  for (const p of requests) {
    assert(p.currentAccountOnly && p.archived===false && p.includeAttachedThreads===false && p.useStateDbOnly)
    assert.equal(p.sortKey,'updated_at')
    assert.equal(p.sortDirection,'desc')
    assert.equal(p.limit,30)
  }
  assert(calls().every(c=>['initialize','initialized','project/list','thread/list'].includes(c.method)))
})

test('picker hides other tasks’ managed chats even in a shared project and respects known untagged moves',async t=>{
  const {client,config,dir}=fixture(t)
  const rows=[
    {threadSource:null},{threadSource:'forma-doc',cwd:dir},
    {threadSource:'forma-doc:'+basename(dir)},{threadSource:'forma-doc:other'},
    {threadSource:'forma-doc'},{threadSource:'forma-doc'}
  ].map((props,i)=>({id:id.slice(0,-1)+i,ephemeral:false,cwd:tmpdir(),projectId:null,...props}))
  config({active:[{data:rows}]})
  const list=async options=>(await client.listThreads({cwd:dir,...options})).threads.map(t=>t.id)
  assert.deepEqual(await list(),rows.slice(0,3).map(t=>t.id))
  assert.deepEqual(await list({readonlyIds:[rows[3].id,rows[4].id]}),[0,1,2,4].map(i=>rows[i].id))
})

test('recovering a lost readonly record requires the precise private copy or matching task tag and project',async t=>{
  const {client,config,calls,dir}=fixture(t)
  const project={id:'p',path:tmpdir()}
  const tagged={createdAt:15,projectId:project.id,cwd:project.path,threadSource:'forma-doc:'+basename(dir)}
  const pages=[{data:[{id:'p',roots:[{path:project.path}]}]}]
  config({thread:{createdAt:12}})
  assert.deepEqual(await client.originalSession(id,dir),{id,createdAt:12000,projectTag:false})
  config({thread:tagged,pages})
  assert.deepEqual(await client.originalSession(id,dir),{id,createdAt:15000,projectTag:true,project})
  for (const change of [{threadSource:'forma-doc:other'},{threadSource:'forma-doc'},
    {threadSource:null,cwd:dir},{projectId:'q'},{cwd:dir},{forkedFromId:id},{attachedToThreadId:id}]) {
    config({thread:{...tagged,...change},pages})
    await assert.rejects(client.originalSession(id,dir))
  }
  assert(calls().every(c=>['initialize','initialized','thread/read','project/list'].includes(c.method)))
  assert(calls().filter(c=>c.method==='thread/read').every(c=>c.p.includeTurns===false))
})

test('reattaching marks completed turn IDs via headers only, and forgets verification on failure',async t=>{
  const {client,config,calls,dir}=fixture(t)
  const turns=[turn(4,'inProgress'),turn(3),turn(2,'failed'),turn(1)]
  const request={cwd:dir,threadId:id}
  config({turns})
  assert.deepEqual(await client.reverify(request),['turn-3','turn-1'])
  const history=calls().filter(c=>c.method==='thread/turns/list')
  assert.equal(history.length,2)
  assert(history.every(c=>c.p.itemsView==='notLoaded'))
  const resume=calls().find(c=>c.method==='thread/resume').p
  assert.equal(resume.sandbox,'read-only')
  assert.equal(resume.approvalPolicy,'never')
  assert.equal(resume.excludeTurns,true)
  turns[0]=turn(4)
  config({turns})
  assert.deepEqual((await client.read(id)).turns.map(t=>t.id),['turn-4'])
  for (const failure of [{sandbox:'workspaceWrite'},{fail:'thread/turns/list',error:'failed'},
    {turns:[{status:'completed'}]},{thread:{threadSource:'forma-doc:other'}}]) {
    config(failure)
    await assert.rejects(client.reverify(request))
    await assert.rejects(client.read(id),/关联/)
  }
})

test('automatic fallback only considers active bindings visible to this account, in Forma order',async t=>{
  const {client,config,calls}=fixture(t)
  const ids=Array.from({length:101},(_,i)=>id.slice(0,-3)+String(i).padStart(3,'0'))
  config({archived:[{data:[{id:ids[0]}]}],active:[
    {data:[{id},{id:ids[8]},null,{id:ids[100]}],nextCursor:'1'},
    {data:[{id:ids[4]}]}
  ]})
  const found=await client.activeThreadIds(['invalid',null,...ids,ids[4]])
  assert.deepEqual([...found],[ids[4],ids[8],ids[100]])
  const requests=calls().filter(c=>c.method.startsWith('thread/'))
  assert.deepEqual(requests.map(({p})=>[p.includedThreadIds,p.cursor]),[
    [ids.slice(0,100),undefined],[ids.slice(0,100),'1'],[[ids[100]],undefined]
  ])
  assert(requests.every(({method,p})=>method==='thread/list' && p.archived===false &&
    p.currentAccountOnly && p.includeAttachedThreads===false && p.useStateDbOnly))
  config({fail:'thread/list',error:'unavailable'})
  assert.deepEqual(await client.activeThreadIds([id]),new Set())
})

test('archive lookup checks only the named chat, including later index pages',async t=>{
  const {client,config,calls}=fixture(t)
  const other=id.slice(0,-1)+'1'
  config({archived:[{data:[{id:other}],nextCursor:'1'},{data:[{id}]}]})
  assert.equal(await client.isArchived(id),true)
  assert.deepEqual(calls().filter(c=>c.method.startsWith('thread/')).map(({method,p})=>
    [method,p.archived,p.includedThreadIds,p.cursor]),[
    ['thread/list',true,[id],undefined],['thread/list',true,[id],'1']
  ])
  assert(calls().filter(c=>c.method==='thread/list').every(({p})=>
    p.currentAccountOnly && p.includeAttachedThreads===false && p.useStateDbOnly))
})

test('missing, unindexed or unrelated threads cannot count as confirmed archived',async t=>{
  const {client,config,calls}=fixture(t)
  const other=id.slice(0,-1)+'1'
  config({archived:[{data:[{id:other}]}],active:[{data:[{id}]}]})
  assert.equal(await client.isArchived(id),undefined)
  assert.equal(await client.isArchived('invalid'),undefined)
  assert.equal(calls().filter(c=>c.method==='thread/list').length,1)
  assert.equal(await client.isArchived(id,true),false)
  config({archived:[{data:[]}],active:[{data:[]}]})
  assert.equal(await client.isArchived(id,true),undefined)
})

test('opening a document with one archived chat keeps its URL, contents and history without a replacement',async t=>{
  const {client,config,calls,dir}=fixture(t)
  const app=new Workbench({home:join(dir,'profile'),bridge:client})
  app.origin='http://127.0.0.1:12345'
  const path=join(dir,'原稿.md'), old=id.slice(0,-1)+'1'
  writeFileSync(path,'原文')
  const doc=app.library.open({path})
  doc.attach(old)
  config({thread:{cwd:doc.cwd},archived:[{data:[{id:old}]}],pages:[{data:[]}]})
  try {
    const opened=await app.command({action:'open',docId:doc.id})
    assert.equal(opened.url,opened.browserUrl)
    assert.equal(app.current.session.status,'archived')
    assert.equal((await app.command({action:'open',path})).url,opened.url)
    assert.equal(doc.data.current,old)
    assert.deepEqual(doc.data.sessions.map(s=>s.id),[old])
    assert.equal(readFileSync(path,'utf8'),'原文')
    assert.ok(!calls().some(r=>['thread/start','thread/resume','thread/unarchive','turn/start'].includes(r.method)))
  } finally {await app.close()}
})

test('creates and resumes only a persistent named read-only document session, without sending a turn', async t => {
  const { client, calls, dir } = fixture(t)
  assert.equal(await client.create({ cwd: dir, title: '标题', instructions: '文档只读' }), id)
  assert.equal(await client.verify({ cwd: dir, threadId: id }), true)
  const requests = calls()
  for (const method of ['thread/start', 'thread/resume']) {
    const { p } = requests.find(x => x.method === method)
    assert.equal(p.sandbox, 'read-only')
    assert.equal(p.approvalPolicy, 'never')
    if (method==='thread/start') assert.equal(p.developerInstructions,'文档只读')
    else {
      assert.match(p.developerInstructions,/forma materials/)
      assert.match(p.developerInstructions,/material --scope/)
      assert(p.developerInstructions.includes(join(dir,'current.md')))
    }
  }
  assert.equal(requests.find(x => x.method === 'thread/start').p.ephemeral, false)
  assert.deepEqual(requests.filter(x=>x.method==='thread/inject_items').map(x=>x.p),[
    {threadId:id,items:[{type:'message',role:'developer',content:[{type:'input_text',text:'文档只读'}]}]}
  ])
  assert.deepEqual(requests.find(x => x.method === 'thread/name/set').p, { threadId: id, name: '标题' })
  assert(!requests.some(x => x.method.startsWith('turn/')))
})

test('opening an unmatched document omits projectId from thread/start even with a default project',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const app=new Workbench({home:join(dir,'profile'),bridge:client})
  app.origin='http://127.0.0.1:12345'
  const project=join(dir,'写作'), outside=join(dir,'写作备份')
  mkdirSync(project)
  mkdirSync(outside)
  const path=join(outside,'正文.md')
  writeFileSync(path,'原文')
  const doc=app.library.open({path})
  config({thread:{cwd:doc.cwd},pages:[{data:[{id:'default',name:'写作',roots:[{path:project}]}]}]})
  try {
    await app.command({action:'setDefaultProject',projectId:'default'})
    const opened=await app.command({action:'open',path})
    assert.equal(new URL(opened.url).pathname,'/'+id)
    const starts=calls().filter(r=>r.method==='thread/start')
    assert.equal(starts.length,1)
    const {p}=starts[0]
    assert.equal('projectId' in p,false)
    assert.equal('runtimeWorkspaceRoots' in p,false)
    assert.equal(p.cwd,doc.cwd)
    assert.equal(p.sandbox,'read-only')
    assert.equal('project' in doc.data.sessions[0],false)
    assert.equal(app.library.defaultProject.id,'default')
  } finally { await app.close() }
})

test('rejects unbound, foreign, forked, ephemeral and relocated chats before resume', async t => {
  const { config, client, calls, dir } = fixture(t)
  await assert.rejects(client.read(id), /关联/)
  for (const thread of [{threadSource:null}, {forkedFromId:id}, {ephemeral:true}, {cwd:tmpdir()}, {id:'other'}]) {
    config({ thread })
    await assert.rejects(client.verify({ cwd: dir, threadId: id }), /当前任务/)
  }
  assert(!calls().some(x => x.method === 'thread/resume'))
})

test('new ordinary chats preserve Codex defaults, carry review guidance and never use a managed root',async t=>{
  const {dir,config,client,calls}=fixture(t)
  for (const project of [undefined,{id:'writing',path:dir}]) {
    config({thread:{threadSource:null,projectId:project?.id},policy:'on-request',sandbox:'workspaceWrite'})
    assert.equal(await client.create({kind:'ordinary',cwd:dir,project,title:'我的文档',instructions:'先审阅'}),id)
    const start=calls().filter(r=>r.method==='thread/start').at(-1)
    assert.deepEqual(start.p,{cwd:dir,ephemeral:false,...(project && {projectId:project.id})})
    assert.equal(calls().find(r=>r.method==='thread/inject_items').p.items[0].content[0].text,'先审阅')
    assert.equal(calls().find(r=>r.method==='thread/name/set').p.name,'我的文档')
  }
  assert(!calls().some(r=>['thread/settings/update','turn/start','thread/resume','thread/turns/list'].includes(r.method)))
  for (const thread of [{threadSource:'forma-doc'},{threadSource:null,projectId:'elsewhere'},
    {threadSource:null,ephemeral:true},{threadSource:null,cwd:tmpdir()}]) {
    config({thread})
    await assert.rejects(client.create({kind:'ordinary',cwd:dir}),/无法核对/)
  }
})

test('ordinary active and forked chats are checked by metadata alone and never enrolled for polling', async t => {
  const {config, client, calls} = fixture(t)
  for (const thread of [
    {threadSource:null, status:{type:'active'}},
    {threadSource:'desktop', forkedFromId:'parent', status:{type:'notLoaded'}}
  ]) {
    config({thread, sandbox:'workspaceWrite', policy:'on-request'})
    assert.equal(await client.checkOrdinary(id), true)
    await assert.rejects(client.read(id), /请先关联会话/)
  }
  assert.deepEqual(calls().map(x=>x.method), ['initialize','initialized','thread/read','thread/read'])
  for (const request of calls().slice(2)) {
    assert.deepEqual(request.p, {threadId:id, includeTurns:false})
  }
})

test('a disconnected app-server reader can reopen without treating authorization errors as temporary',async t=>{
  const {config,client,calls}=fixture(t)
  config({disconnect:'thread/read'})
  await assert.rejects(client.checkOrdinary(id),{code:'CODEX_UNAVAILABLE'})
  config({fail:'thread/read',error:'service temporarily unavailable'})
  await assert.rejects(client.checkOrdinary(id),{code:'CODEX_UNAVAILABLE'})
  for (const error of ['authorization required','permission denied','thread not found','unauthorized']) {
    config({fail:'thread/read',error})
    await assert.rejects(client.checkOrdinary(id),e=>!e.code)
  }
  config({thread:{threadSource:null}})
  assert.equal(await client.checkOrdinary(id),true)
  assert.equal(calls().filter(c=>c.method==='initialize').length,2)
  assert(calls().every(c=>['initialize','initialized','thread/read'].includes(c.method)))
})

test('ordinary binding rejects invalid, unavailable, temporary, subagent and managed thread identities', async t => {
  const {config, client, calls} = fixture(t)
  for (const invalid of [null, [id], 'bad']) await assert.rejects(client.checkOrdinary(invalid), /编号/)
  for (const properties of [
    {id:'other'}, {ephemeral:true}, {parentThreadId:'parent'}, {source:{subAgent:'review'}},
    {threadSource:'forma-doc'}, {threadSource:'forma-doc:'+id}
  ]) {
    config({thread:{threadSource:null,...properties}})
    await assert.rejects(client.checkOrdinary(id), /会话/)
  }
  config({fail:'thread/read',error:'thread not found'})
  await assert.rejects(client.checkOrdinary(id), /无法连接/)
  config({fail:'thread/read',error:'Thread '+id+' was deleted'})
  await assert.rejects(client.checkOrdinary(id), {code:'DELETED'})
  assert(calls().every(x=>['initialize','initialized','thread/read'].includes(x.method)))
  assert.equal(calls().filter(x=>x.method==='thread/read').length,8)
})

test('project picker pages through local projects without exposing extra metadata', async t => {
  const {config,client,calls,dir}=fixture(t)
  const project={id:'a',name:'稿件',roots:[{path:dir}],metadata:{private:'internal'}}
  config({pages:[
    {data:[project,{id:'rootless',name:'无目录',roots:[]}],nextCursor:'1'},
    {data:[{...project,id:'b',name:'备忘'}],nextCursor:null}
  ]})
  assert.deepEqual(await client.projects(),[
    {id:'a',name:'稿件',path:dir},{id:'b',name:'备忘',path:dir}
  ])
  assert.equal(calls()[0].p.capabilities.experimentalApi,true)
  assert(!calls().some(x=>x.method.startsWith('thread/')))
})

test('ordinary project lookup prefers the thread ID binding and accepts only an unambiguous directory fallback',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const a={id:'a',name:'写作',roots:[{path:dir}]}
  const b={...a,id:'b',roots:[{path:tmpdir()}]}
  const source=(projectId,projects=[a,b])=>config({
    thread:{threadSource:'desktop',projectId},pages:[{data:projects,nextCursor:null}]
  })
  source(b.id)
  assert.deepEqual(await client.ordinaryProject(id),{id:b.id,name:b.name,path:tmpdir()})
  source(null)
  assert.equal((await client.ordinaryProject(id)).id,a.id)
  source(null,[b])
  assert.equal(await client.ordinaryProject(id),undefined)
  source(null,[a,{...a,id:'other'}])
  await assert.rejects(client.ordinaryProject(id),/无法确认/)
  source('removed')
  await assert.rejects(client.ordinaryProject(id),/无法确认/)
  config({thread:{threadSource:'forma-doc'}})
  await assert.rejects(client.ordinaryProject(id),/Forma 创建的只读会话/)
  assert(calls().every(x=>['initialize','initialized','thread/read','project/list'].includes(x.method)))
  assert(calls().filter(x=>x.method==='thread/read').every(x=>x.p.includeTurns===false))
})

test('folder matching can see every local root without duplicating the native project menu',async t=>{
  const {config,client,dir}=fixture(t)
  const other=join(dir,'第二个目录')
  config({pages:[{data:[{id:'a',name:'写作',roots:[{path:dir},{path:'relative'},{path:other}]}]}]})
  assert.deepEqual(await client.projects(),[{id:'a',name:'写作',path:dir}])
  assert.deepEqual(await client.projects({allRoots:true}),[
    {id:'a',name:'写作',path:dir},{id:'a',name:'写作',path:other}
  ])
})

test('grouped chats use a shared project but bind to just one private document copy',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const project={id:'a',path:tmpdir()}
  const thread={projectId:project.id,cwd:project.path,threadSource:'forma-doc:'+basename(dir)}
  config({thread})
  const instructions='只读取当前文稿副本'
  assert.equal(await client.create({cwd:dir,project,instructions}),id)
  await client.verify({cwd:dir,project,threadId:id})
  const requests=calls()
  const start=requests.find(x=>x.method==='thread/start').p
  assert.equal(start.cwd,project.path)
  assert.equal(start.projectId,project.id)
  const resumed=requests.find(x=>x.method==='thread/resume').p
  assert.match(resumed.developerInstructions,/forma materials/)
  assert(resumed.developerInstructions.includes(join(dir,'current.md')))
  for (const r of requests.filter(x=>['thread/start','thread/resume'].includes(x.method))) {
    assert.equal(r.p.sandbox,'read-only')
    assert.equal(r.p.approvalPolicy,'never')
    assert.deepEqual(r.p.runtimeWorkspaceRoots,[dir])
  }
  assert.deepEqual(requests.find(x=>x.method==='thread/inject_items').p,
    {threadId:id,items:[{type:'message',role:'developer',content:[{type:'input_text',text:instructions}]}]})
  assert(!requests.some(x=>x.method.startsWith('turn/')))
  config({thread:{...thread,threadSource:'forma-doc:other'}})
  await assert.rejects(client.verify({cwd:dir,project,threadId:id}),/当前任务/)
  config({thread:{...thread,projectId:null}})
  await assert.rejects(client.create({cwd:dir,project,instructions}),/工程/)
  config({thread,roots:[project.path]})
  await assert.rejects(client.create({cwd:dir,project,instructions}),/工作目录/)
  assert.equal(calls().filter(x=>x.method==='thread/inject_items').length,1)
  assert.equal(calls().filter(x=>x.method==='thread/resume').length,1)
})

test('selecting a tagged history chat follows a changed cwd only after rechecking the original private copy',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const project={id:'work',path:join(dir,'old')}, cwd=join(dir,'new')
  mkdirSync(cwd)
  const thread={projectId:project.id,cwd,threadSource:'forma-doc:'+basename(dir)}
  const options={cwd:dir,threadId:id,project,history:true}
  config({thread})
  const result=await client.verify(options)
  assert.deepEqual(result,{project:{id:project.id,path:cwd}})
  assert.equal(project.path,join(dir,'old'))
  const requests=calls()
  assert.deepEqual(requests.filter(r=>r.method.startsWith('thread/')).map(r=>r.method),['thread/read','thread/resume'])
  const resume=requests.find(r=>r.method==='thread/resume').p
  assert.equal(resume.threadId,id)
  assert.equal(resume.sandbox,'read-only')
  assert.equal(resume.approvalPolicy,'never')
  assert.deepEqual(resume.runtimeWorkspaceRoots,[dir])
  assert(!('cwd' in resume))
  assert(resume.developerInstructions.includes(join(dir,'current.md')))
  assert.deepEqual((await client.read(id)).turns,[])
  config({thread:{...thread,cwd:project.path}})
  await assert.rejects(client.read(id),/工作目录/)
  assert.equal(calls().filter(r=>r.method==='thread/resume').length,1)
})

test('current binding rechecks a moved project before reading the original turns',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const project={id:'work',path:join(dir,'old')}
  const thread={projectId:project.id,cwd:join(dir,'new'),threadSource:'forma-doc:'+basename(dir)}
  const options={cwd:dir,threadId:id,project,current:true,desktop:{previousProjectId:'prior'}}
  for (const mismatch of [{threadSource:'forma-doc:other'},{projectId:'other'},
    {cwd:'relative'},{environments:[{runtimeWorkspaceRoots:[thread.cwd]}]}]) {
    config({thread:{...thread,...mismatch}})
    await assert.rejects(client.verify(options),/任务|工程|工作目录|副本/)
  }
  assert(!calls().some(r=>r.method==='thread/resume'))
  for (const change of [{sandbox:'workspaceWrite'},{roots:[thread.cwd]},{policy:'on-request'},
    {onResume:{cwd:project.path}},{onResume:{projectId:'prior'}},{fail:'thread/resume',error:'active writer'}]) {
    config({thread,...change})
    await assert.rejects(client.verify(options))
    await assert.rejects(client.read(id),/请先关联/)
  }
  config({thread,turns:[turn(1)]})
  assert.deepEqual(await client.verify(options),{project:{id:project.id,path:thread.cwd}})
  assert.deepEqual((await client.read(id)).turns.map(t=>t.id),['turn-1'])
  config({thread:{...thread,projectId:'prior'}})
  await assert.rejects(client.read(id),/工程/)
  config({thread:{...thread,cwd:project.path}})
  await assert.rejects(client.read(id),{code:'CWD_CHANGED'})
  assert.equal(calls().filter(r=>r.method==='thread/turns/list').length,1)
  assert(!calls().some(r=>/settings\/update|metadata\/update|thread\/start|^turn\/|inject_items/.test(r.method)))
})

test('a moved chat needs both the task tag and original project before any resume',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const project={id:'work',path:join(dir,'old')}
  const thread={projectId:project.id,cwd:join(dir,'new'),threadSource:'forma-doc:'+basename(dir)}
  const options={cwd:dir,threadId:id,project,history:true}
  for (const changes of [{threadSource:'forma-doc:other'},{threadSource:'forma-doc'},{projectId:'other'},
    {projectId:null},{id:'other'},{parentThreadId:'other'},{attachedToThreadId:'other'},
    {forkedFromId:'other'},{ephemeral:true},{cwd:'relative'},{cwd:null}]) {
    config({thread:{...thread,...changes}})
    await assert.rejects(client.verify(options),/任务|工作目录|工程/)
  }
  config({thread:{...thread,threadSource:'forma-doc'}})
  await assert.rejects(client.verify({...options,projectTag:false}),/工作目录/)
  config({thread})
  await assert.rejects(client.verify({...options,desktop:{pending:{from:dir}}}),/工作目录/)
  await assert.rejects(client.verify({...options,current:true}),/工作目录/)
  await assert.rejects(client.verify({...options,history:false}),/工作目录/)
  assert(!calls().some(r=>r.method==='thread/resume'))
})

test('changed-directory history rejects weaker permissions or a second move during resume',async t=>{
  const {config,client,calls,dir}=fixture(t)
  const project={id:'work',path:join(dir,'old')}
  const thread={projectId:project.id,cwd:join(dir,'new'),threadSource:'forma-doc:'+basename(dir)}
  const options={cwd:dir,threadId:id,project,history:true}
  for (const [change,reason] of [[{policy:'on-request'},/只读/],[{sandbox:'workspaceWrite'},/只读/],
    [{roots:[dir,thread.cwd]},/文档副本/],[{roots:[thread.cwd]},/文档副本/],
    [{onResume:{threadSource:'forma-doc:other'}},/当前任务/],[{onResume:{cwd:project.path}},/工作目录/],
    [{onResume:{projectId:'other'}},/工程/],[{fail:'thread/resume',error:'active writer'},/正在|占用|使用/]]) {
    config({thread,...change})
    await assert.rejects(client.verify(options),reason)
    await assert.rejects(client.read(id),/请先关联/)
  }
  assert(!calls().some(r=>/settings\/update|metadata\/update|thread\/start|turns\/list/.test(r.method)))
})

function desktopHistory(t) {
  const {config,client,calls,dir}=fixture(t)
  const project={id:'work',path:join(dir,'old')}
  const thread={projectId:project.id,cwd:join(dir,'new'),threadSource:'forma-doc:'+basename(dir),
    path:join(dir,'sessions','rollout-'+id+'.jsonl')}
  const options={cwd:dir,threadId:id,project,history:true}
  mkdirSync(join(dir,'sessions'))
  const meta=roots=>writeFileSync(thread.path,JSON.stringify({type:'session_meta',
    payload:{id,thread_source:thread.threadSource,runtime_workspace_roots:roots}})+'\n')
  const sql=input=>execFileSync('/usr/bin/sqlite3',['-init','/dev/null',join(dir,'state_5.sqlite')],{input})
  sql('CREATE TABLE threads (id TEXT PRIMARY KEY,thread_source,project_id,cwd,approval_mode,sandbox_policy,rollout_path);')
  const record=({access='read',approval='never',source=thread.threadSource}={})=>{
    const policy={type:'managed',file_system:{type:'restricted',entries:[
      {path:{type:'special',value:{kind:'root'}},access}]},network:'restricted'}
    const row=[id,source,project.id,thread.cwd,approval,JSON.stringify(policy),thread.path]
    sql('REPLACE INTO threads VALUES('+row.map(s=>"'"+s.replaceAll("'","''")+"'").join(',')+');')
  }
  meta([dir])
  record()
  const moved={id:project.id,path:thread.cwd}
  return {config,client,calls,dir,thread,options,meta,record,moved,sql}
}

function addEmptyState(sql) {
  sql(`ALTER TABLE threads ADD COLUMN archived DEFAULT 0;
    ALTER TABLE threads ADD COLUMN archived_at;
    ALTER TABLE threads ADD COLUMN has_user_event DEFAULT 0;
    ALTER TABLE threads ADD COLUMN first_user_message DEFAULT '';
    ALTER TABLE threads ADD COLUMN attached_thread_parent_id;
    ALTER TABLE threads ADD COLUMN creator_user_id DEFAULT 'user';
    ALTER TABLE threads ADD COLUMN creator_account_id DEFAULT 'account';`)
}

test('an unlisted ordinary chat needs a matching binding, owner, local record and zero turns on each archive check',
  {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,thread,sql}=desktopHistory(t)
  const owner={sessionId:'current',isActive:true,userId:'user',selectedWorkspaceAccountId:'account'}
  const accounts={activeSessionId:owner.sessionId,sessions:[owner]}
  Object.assign(thread,{threadSource:null,source:'vscode',status:{type:'notLoaded'}})
  const data={thread,accounts}
  const binding={id,kind:'ordinary'}
  const menu=async()=> (await client.sessionLabels([binding],{archiveCandidates:new Map([[id,binding]])}))[0].archived
  const archive=()=>client.setArchived(id,true,binding)
  config(data)
  addEmptyState(sql)
  sql("UPDATE threads SET thread_source=NULL, approval_mode='on-request', sandbox_policy='{}'")
  assert.equal(await menu(),false)
  assert.equal((await client.sessionLabels([binding]))[0].archived,undefined)
  assert.deepEqual(await client.activeThreadIds([id]),new Set())
  await assert.rejects(client.setArchived(id,false,binding),{status:409})
  for (const other of [undefined,{id},{...binding,id:'other'},{...binding,archived:true}]) {
    await assert.rejects(client.setArchived(id,true,other),{status:409})
  }
  for (const change of [{ephemeral:true},{id:'other'},{source:{subAgent:{}}},{forkedFromId:id},
    {parentThreadId:id},{attachedToThreadId:id},{threadSource:'forma-doc'},{projectId:null},
    {cwd:'/'},{path:'/missing'},{status:{type:'active'}},{canAcceptDirectInput:false}]) {
    config({...data,thread:{...thread,...change}})
    assert.equal(await menu(),undefined,JSON.stringify(change))
    await assert.rejects(archive(),{status:409})
  }
  for (const change of [{turns:[turn(1)]},{turns:[turn(1,'inProgress')]},
    {accounts:{...accounts,sessions:[{...owner,userId:'other'}]}},
    {accounts:{...accounts,sessions:[{...owner,selectedWorkspaceAccountId:'other'}]}},
    {accounts:{...accounts,sessions:[owner,owner]}},{fail:'thread/read'},{fail:'thread/turns/list'},
    {fail:'thread/list'},{fail:'accountSession/list'}]) {
    config({...data,...change})
    assert.equal(await menu(),undefined)
    await assert.rejects(archive())
  }
  config(data)
  sql('CREATE TABLE saved AS SELECT * FROM threads')
  for (const change of ['archived=1','archived_at=12','has_user_event=1',"first_user_message='hello'",
    "attached_thread_parent_id='other'","thread_source='forma-doc'","rollout_path='other'"]) {
    assert.equal(await menu(),false)
    sql('UPDATE threads SET '+change)
    await assert.rejects(archive(),{status:409})
    assert.equal(await menu(),undefined,change)
    sql('REPLACE INTO threads SELECT * FROM saved;')
  }
  assert(!calls().some(r=>/thread\/(start|resume|archive|unarchive|settings|metadata)|turn\/start/.test(r.method)))
  await archive()
  assert.deepEqual(calls().filter(r=>r.method==='thread/archive').map(r=>r.p),[{threadId:id}])
})

test('the archive menu and the write independently verify an unlisted empty reader',
  {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,dir,thread,moved,sql}=desktopHistory(t)
  mkdirSync(moved.path)
  const owner={sessionId:'current',isActive:true,userId:'user',selectedWorkspaceAccountId:'account'}
  const accounts={activeSessionId:owner.sessionId,sessions:[owner]}
  const data={thread:{...thread,status:{type:'notLoaded'}},accounts}
  config(data)
  addEmptyState(sql)
  const menu=async()=> (await client.sessionLabels([{id}],{archiveCandidates:new Map([[id,{id}]])}))[0].archived
  assert.equal(await menu(),undefined)
  await assert.rejects(client.setArchived(id,true),{status:409})
  await client.create({cwd:dir,title:'测试',instructions:'只读',project:moved})
  const start=calls().length
  assert.equal(await menu(),false)
  assert.equal((await client.sessionLabels([{id}]))[0].archived,undefined)
  assert.equal((await client.sessionLabels([{id}],{archiveCandidates:new Map()}))[0].archived,undefined)
  config({...data,archived:[{data:[{id}]}]})
  assert.equal(await menu(),true)
  for (const failed of [{fail:'thread/list'},{fail:'thread/turns/list'},
    {archived:[{data:[],nextCursor:'0'}]},{active:[{data:[],nextCursor:'0'}]}]) {
    config({...data,...failed})
    assert.equal(await menu(),undefined)
  }
  assert(!calls().slice(start).some(r=>['thread/start','thread/resume','thread/archive','thread/unarchive'].includes(r.method)))
  config(data)
  await assert.rejects(client.setArchived(id,false),{status:409})
  for (const override of [{accounts:{...accounts,activeSessionId:'other'}},
    {thread:{...data.thread,threadSource:'forma-doc:other'}},{thread:{...thread,status:{type:'active'}}},
    {thread},{turns:[turn(1,'inProgress')]}]) {
    config({...data,...override})
    assert.equal(await menu(),undefined)
    await assert.rejects(client.setArchived(id,true),{status:409})
  }
  config(data)
  assert.equal(await menu(),false)
  sql('UPDATE threads SET has_user_event=1')
  await assert.rejects(client.setArchived(id,true),{status:409})
  assert.equal(await menu(),undefined)
  sql('UPDATE threads SET has_user_event=0')
  assert(!calls().some(r=>r.method==='thread/archive'))
  await client.setArchived(id,true)
  assert.deepEqual(calls().filter(r=>r.method==='thread/archive').map(r=>r.p),[{threadId:id}])
})

for (const withProject of [false,true]) {
  test('an unlisted first comment requires the same verified, unarchived read-only chat '+(withProject?'in a project':'without a project'),
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
    const {config,client,calls,dir,thread,meta,moved,sql}=desktopHistory(t)
    if (withProject) mkdirSync(moved.path)
    if (!withProject) {
      Object.assign(thread,{projectId:null,cwd:dir,threadSource:'forma-doc'})
      sql("UPDATE threads SET project_id=NULL, cwd='"+dir.replaceAll("'","''")+"', thread_source='forma-doc'")
      meta([dir])
    }
    const owner={sessionId:'current',isActive:true,userId:'user',selectedWorkspaceAccountId:'account'}
    const accounts={activeSessionId:owner.sessionId,sessions:[owner]}
    const data={thread,accounts}
    config(data)
    const check=async()=> (await client.activeThreadIds([id])).has(id)
    assert.equal(await check(),false) // A valid ID alone is not a binding.
    await client.create({cwd:dir,title:'测试',instructions:'只读',project:withProject?moved:undefined})
    assert.equal(await check(),false) // Older DB without positive evidence.
    addEmptyState(sql)
    const start=calls().length
    assert.equal(await check(),true)
    assert.deepEqual(calls().slice(start).map(r=>r.method),['thread/list','accountSession/list','thread/read'])
    assert.deepEqual(calls().at(-1).p,{threadId:id,includeTurns:false})
    if (!withProject) {
      config({...data,thread:{...thread,projectId:undefined}})
      assert.equal(await check(),true)
    }
    assert.deepEqual(await client.activeThreadIds([id],{listedOnly:true}),new Set())
    assert.deepEqual(await client.activeThreadIds([id,id.slice(0,-1)+'2']),new Set())
    for (const change of [{id:id.slice(0,-1)+'2'},{threadSource:'forma-doc:foreign'},{cwd:'/other'},
      {projectId:'other'},{attachedToThreadId:'other'},{forkedFromId:id},{ephemeral:true},
      {canAcceptDirectInput:false}]) {
      config({...data,thread:{...thread,...change}})
      assert.equal(await check(),false,JSON.stringify(change))
    }
    for (const override of [{fail:'thread/list'},{fail:'thread/read'},{fail:'accountSession/list'},
      {accounts:{...accounts,activeSessionId:'other'}},{accounts:{...accounts,sessions:[]}},
      {accounts:{...accounts,sessions:[owner,owner]}}]) {
      config({...data,...override})
      assert.equal(await check(),false)
    }
    config(data)
    meta(['/other'])
    assert.equal(await check(),false)
    meta([dir])
    for (const change of ['archived=1','archived=NULL','archived_at=123','has_user_event=1',
      "first_user_message='existing'","attached_thread_parent_id='parent'",
      "creator_user_id='other'","creator_account_id='other'","approval_mode='on-request'",
      "sandbox_policy='{}'","thread_source='other'","rollout_path='/other'"]) {
      sql('CREATE TABLE previous AS SELECT * FROM threads; UPDATE threads SET '+change)
      assert.equal(await check(),false,change)
      sql('DELETE FROM threads; INSERT INTO threads SELECT * FROM previous; DROP TABLE previous')
    }
    assert.equal(await check(),true)
    client.forget(id)
    assert.equal(await check(),false)
    config({active:[{data:[{id}]}]})
    const count=calls().length
    assert.equal(await check(),true)
    assert.deepEqual(calls().slice(count).map(r=>r.method),['thread/list'])
    assert(!calls().some(r=>['thread/resume','thread/settings/update','turn/start','thread/turns/list'].includes(r.method)))
  })
}

test('verified history switches reuse readers and check the current account and policy each time',
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,thread,options,record,meta,moved}=desktopHistory(t)
  const active=[{data:[{id,...thread}]}]
  config({thread,active})
  assert.deepEqual(await client.verify(options),{desktopReadOnly:true,project:moved})
  assert.deepEqual(await client.verify({...options,project:moved}),{desktopReadOnly:true})
  const current={...options,current:true,history:false}
  assert.deepEqual(await client.verify(current),{desktopReadOnly:true,project:moved})
  const lookups=calls().filter(r=>r.method==='thread/list')
  assert.equal(lookups.length,3)
  for (const {p} of lookups) {
    assert.deepEqual(p.includedThreadIds,[id])
    assert(p.currentAccountOnly && p.useStateDbOnly && !p.archived && !p.includeAttachedThreads)
  }
  record({access:'write'})
  await assert.rejects(client.verify(current),/只读/)
  await assert.rejects(client.verify(options),/只读/)
  record()
  meta([thread.cwd])
  await assert.rejects(client.verify(options),/文档副本/)
  await assert.rejects(client.read(id),/请先关联/)
  assert(!calls().some(r=>['account/read','thread/resume','thread/turns/list'].includes(r.method)))
})

test('changing permissions during a history lookup stops the switch before polling',
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,thread,options,record}=desktopHistory(t)
  config({thread})
  client.activeThreadIds=async()=>{record({access:'write'});return new Set([id])}
  await assert.rejects(client.verify(options),/只读权限已变化/)
  await assert.rejects(client.read(id),/请先关联/)
  assert(!calls().some(r=>r.method==='thread/resume'))
})

test('missing local evidence still requires a full resume with strict policy and copy checks',
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,thread,options,moved}=desktopHistory(t)
  rmSync(thread.path)
  for (const change of [{sandbox:'workspaceWrite'},{policy:'on-request'},{roots:[thread.cwd]}]) {
    config({thread,active:[{data:[{id}]}],...change})
    await assert.rejects(client.verify(options),/只读|文档副本/)
    await assert.rejects(client.read(id),/请先关联/)
  }
  config({thread})
  assert.deepEqual(await client.verify(options),{project:moved})
  assert.equal(calls().filter(r=>r.method==='thread/resume').length,4)
})

test('a busy desktop history chat needs matching task, copy and read-only policy even after switching',
    {skip:!existsSync('/usr/bin/sqlite3')},async t=>{
  const {config,client,calls,dir,thread,options,meta,record,moved}=desktopHistory(t)
  // Unknown account visibility must still take the full verification path.
  config({thread,fail:'thread/resume',error:'active writer',turns:[turn(1)]})
  assert.deepEqual(await client.verify(options),{desktopReadOnly:true,project:moved})
  assert.equal(calls().filter(r=>r.method==='thread/resume').length,1)
  assert.deepEqual((await client.read(id)).turns.map(t=>t.id),['turn-1'])
  record({access:'write'})
  await assert.rejects(client.read(id))
  for (const change of [{access:'write'},{approval:'on-request'},{source:'forma-doc:other'}]) {
    record(change)
    await assert.rejects(client.verify(options))
    await assert.rejects(client.read(id),/请先关联/)
  }
  record()
  meta([thread.cwd])
  await assert.rejects(client.verify(options))
  meta([dir])
  await assert.rejects(client.reverify({cwd:dir,threadId:id,project:moved}),{code:'BUSY'})
  assert.equal(calls().filter(r=>r.method==='thread/turns/list').length,1)
  assert(!calls().some(r=>/settings\/update|metadata\/update|thread\/start|^turn\/|inject_items/.test(r.method)))
})

test('requires login and refuses weaker sandbox or approval policies', async t => {
  const { config, client, dir } = fixture(t)
  config({loggedOut:true})
  await assert.rejects(client.create({cwd:dir,title:'标题'}), /登录/)
  config({policy:'on-request'})
  await assert.rejects(client.create({cwd:dir,title:'标题'}), /只读/)
  config({sandbox:'workspaceWrite'})
  await assert.rejects(client.verify({cwd:dir,threadId:id}), /只读/)
  await assert.rejects(client.read(id), /关联/)
})

test('paginated desktop results skip partial, failed, commentary-only and non-user turns, replay stable IDs', async t => {
  const { client, config, dir, executable } = fixture(t)
  const delegated = turn(2)
  delegated.items.shift()
  const note = turn(3)
  note.items.pop()
  const turns = [turn(7,'inProgress'),turn(6),turn(5,'interrupted'),turn(4,'failed'),note,delegated,turn(1)]
  config({turns})
  await client.verify({cwd:dir,threadId:id})
  const first = await client.read(id)
  assert.equal(first.busy, true)
  assert.deepEqual(first.turns.map(x=>x.id), ['turn-1','turn-6'])
  assert.deepEqual(first.turns.at(-1), {id:'turn-6',text:'改好了6',request:'改稿6',completedAt:11000})
  turns[0] = turn(7)
  config({turns})
  const full = await client.read(id)
  assert.equal(full.busy,false)
  assert.deepEqual(full.turns.map(x=>x.id), ['turn-1','turn-6','turn-7'])
  assert.deepEqual(await client.read(id),full)
  await client.close()
  const reopened = new CodexBridge({ executable })
  try {
    await reopened.verify({cwd:dir,threadId:id})
    assert.deepEqual(await reopened.read(id),full)
  } finally { await reopened.close() }
})

test('unloaded, missing or busy sessions do not signal deletion', async t => {
  const { config, client, dir } = fixture(t)
  for (const error of ['thread not loaded: '+id,'thread not found','already has an active writer']) {
    config({ fail:'thread/read', error })
    await assert.rejects(client.verify({cwd:dir,threadId:id}), e=>e.code!=='DELETED')
  }
  config({fail:'thread/read',error:'Thread '+id+' has been deleted'})
  await assert.rejects(client.verify({cwd:dir,threadId:id}), {code:'DELETED'})
})

test('a collected turn bounds idle polling while uncollected turns can be replayed',async t=>{
  const {client,config,dir,calls}=fixture(t)
  const turns=[turn(4),turn(3),turn(2),turn(1)]
  config({turns})
  await client.verify({cwd:dir,threadId:id})
  assert.equal((await client.read(id)).turns.length,4)
  const poll=async()=> (await client.read(id,'turn-4')).turns.map(item=>item.id)
  const pages=()=>calls().filter(c=>c.method==='thread/turns/list').length
  const before=pages()
  assert.deepEqual(await poll(),[])
  assert.equal(pages()-before,1)
  config({turns:[turn(7,'inProgress'),turn(6),turn(5),...turns]})
  assert.deepEqual(await poll(),['turn-5','turn-6'])
  assert.deepEqual(await poll(),['turn-5','turn-6'])
  config({turns:[turn(7),turn(6),turn(5),...turns]})
  assert.deepEqual((await client.read(id,'turn-6')).turns.map(item=>item.id),['turn-7'])
})

test('a repeated turn cursor stops the poll without acknowledging a partial reply',async t=>{
  const {client,config,dir,calls}=fixture(t)
  const turns=[turn(2),turn(1)]
  config({turns,repeatedCursor:true})
  await client.verify({cwd:dir,threadId:id})
  await assert.rejects(client.read(id),/会话轮次不完整/)
  assert.equal(calls().filter(c=>c.method==='thread/turns/list').length,2)
  config({turns})
  assert.deepEqual((await client.read(id)).turns.map(item=>item.id),['turn-1','turn-2'])
})

test('a newer answer cannot hide an older unfinished turn across pages, disconnects or reattachment',async t=>{
  const {client,config,dir}=fixture(t)
  const request={cwd:dir,threadId:id}
  for (const verify of ['verify','reverify']) {
    const partial={...turn(3,'interrupted'),startedAt:Date.now()/1000,completedAt:null}
    const turns=[turn(5),turn(4),partial,turn(2,'inProgress'),turn(1)]
    config({turns})
    await client[verify](request)
    const first=await client.read(id)
    assert.equal(first.busy,true)
    assert.equal(first.checkedThrough,'turn-1')
    config({disconnect:'thread/turns/list'})
    await assert.rejects(client.read(id,first.checkedThrough))
    config({turns:[turn(5),turn(4),turn(3),turn(2),turn(1)]})
    const next=await client.read(id,first.checkedThrough)
    assert.equal(next.busy,false)
    assert.equal(next.checkedThrough,'turn-5')
    assert.deepEqual(next.turns.map(t=>t.id),['turn-2','turn-3','turn-4','turn-5'])
    assert.deepEqual((await client.read(id,next.checkedThrough)).turns,[])
  }
})

test('missing Codex executable produces an actionable error', async t => {
  const {dir} = fixture(t)
  const client = new CodexBridge({executable:join(dir,'missing')})
  await assert.rejects(client.create({cwd:dir,title:'标题'}), /Codex/)
  await client.close()
})

test('an already-open current chat can be observed read-only, never substituted as history',async t=>{
  const { config, client, dir, calls } = fixture(t)
  config({fail:'thread/resume',error:'this thread already has an active writer',turns:[turn(1)]})
  await assert.rejects(client.verify({cwd:dir,threadId:id}),{code:'BUSY'})
  assert.equal(await client.verify({cwd:dir,threadId:id,current:true}),'observing')
  assert.equal((await client.read(id)).turns[0].id,'turn-1')
  assert(!calls().some(x=>x.method.startsWith('turn/')||x.method==='thread/settings/update'))
  config({thread:{threadSource:null},fail:'thread/resume',error:'already has an active writer'})
  await assert.rejects(client.verify({cwd:dir,threadId:id,current:true}),/当前任务/)
})

test('ordinary rebind keeps the same thread, acquires it before moving, and never reads turns or sets permissions',async t=>{
  const {config,client,dir,calls}=fixture(t)
  const project={id:'b',path:join(dir,'B')},folder=join(project.path,'task')
  mkdirSync(folder,{recursive:true})
  config({movable:true,thread:{threadSource:null,projectId:'a'}})
  const session={id,kind:'ordinary'}
  let committed=0
  await client.rebind({cwd:dir,session,project,folder},()=>{committed++})
  const changes=calls().filter(r=>/resume|update/.test(r.method))
  assert.deepEqual(changes.map(r=>[r.method,r.p]),[
    ['thread/resume',{threadId:id,excludeTurns:true}],
    ['thread/settings/update',{threadId:id,cwd:project.path}],
    ['thread/metadata/update',{threadId:id,projectId:'b'}]
  ])
  await client.rebind({cwd:dir,session,folder},()=>{committed++})
  assert.equal(committed,2)
  const current=JSON.parse(readFileSync(join(dir,'config.json'))).thread
  assert.equal(current.cwd,folder)
  assert.equal(current.projectId,null)
  assert.equal(current.id,id)
  assert(!calls().some(r=>r.method.startsWith('turn/') || r.method==='thread/turns/list' ||
    r.method==='thread/inject_items' || r.method==='thread/start' || r.method==='thread/fork' || r.p?.includeTurns))
})

test('read-only rebind keeps its original identity and private copy when joining and leaving a project',async t=>{
  const {config,client,dir,calls}=fixture(t)
  const project={id:'b',path:join(dir,'B')}
  mkdirSync(project.path)
  const session={id}
  config({movable:true,turns:[turn(1)]})
  await client.verify({cwd:dir,threadId:id})
  const first=await client.read(id)
  await client.rebind({cwd:dir,session,project,folder:project.path},()=>{})
  assert.deepEqual(await client.read(id),first)
  const move=calls().find(r=>r.method==='thread/resume' && r.p.runtimeWorkspaceRoots)
  assert.equal(move.p.sandbox,'read-only')
  assert.deepEqual(move.p.runtimeWorkspaceRoots,[dir])
  const injected=calls().find(r=>r.method==='thread/inject_items')
  assert(injected.p.items[0].content[0].text.includes(join(dir,'current.md')))
  await client.verify({cwd:dir,threadId:id,project,projectTag:false})
  await client.rebind({cwd:dir,session:{id,project,projectTag:false},folder:dir},()=>{})
  await client.verify({cwd:dir,threadId:id})
  assert.deepEqual(await client.read(id),first)
  assert(!calls().some(r=>r.method.startsWith('turn/')))
})

test('busy or foreign sessions cannot partially move, and an identical route needs no writer',async t=>{
  const {config,client,dir,calls}=fixture(t)
  const folder=join(dir,'B')
  mkdirSync(folder)
  let committed=0
  const rebind=(to=folder)=>client.rebind({cwd:dir,session:{id,kind:'ordinary'},folder:to},()=>{committed++})
  config({movable:true,thread:{threadSource:null},fail:'thread/resume',error:'already has an active writer'})
  await rebind(dir)
  await assert.rejects(rebind(),{code:'BUSY'})
  config({thread:{threadSource:'forma-doc'}})
  await assert.rejects(rebind())
  assert.equal(committed,1)
  assert.equal(calls().filter(x=>x.method==='thread/resume').length,1)
  assert(!calls().some(r=>r.method.endsWith('/update')))
})

test('a chat that becomes attached during resume cannot be moved as a main thread',async t=>{
  const {config,client,dir,calls}=fixture(t)
  const folder=join(dir,'B')
  mkdirSync(folder)
  config({movable:true,thread:{threadSource:null},onResume:{attachedToThreadId:id.slice(0,-1)+'2'}})
  let commits=0
  await assert.rejects(client.rebind({cwd:dir,session:{id,kind:'ordinary'},folder},()=>commits++),/无法确认原会话/)
  assert.equal(commits,0)
  assert(!calls().some(r=>r.method.endsWith('/update')))
})

test('lost replies and failed local commits restore both Codex fields before returning',async t=>{
  const {config,client,dir}=fixture(t)
  const project={id:'b',path:join(dir,'B')}
  mkdirSync(project.path)
  for (const fail of ['thread/settings/update','thread/metadata/update',null]) {
    config({movable:true,thread:{threadSource:null,projectId:'a'},fail,error:'lost reply'})
    let local=false
    await assert.rejects(client.rebind({cwd:dir,session:{id,kind:'ordinary'},folder:project.path,project},()=>{
      local=true
      throw Error('simulated index error')
    }),e=>e.code!=='UNCONFIRMED')
    assert.equal(local,!fail)
    const {thread}=JSON.parse(readFileSync(join(dir,'config.json')))
    assert.equal(thread.id,id)
    assert.equal(thread.cwd,dir)
    assert.equal(thread.projectId,'a')
  }
})

test('desktop replies require a live token and positive confirmation',async()=>{
  let active
  const moves=new DesktopMoves(event=>{active=event.conversation},70)
  const waiting=moves.request({title:'稿件'})
  const token=active.token
  assert.throws(()=>moves.request({}),/上一次/)
  moves.finish({token:'different',result:'confirmed'})
  moves.finish({token,result:'cancelled'})
  assert.equal(await waiting,false)
  const expired=moves.request({})
  moves.finish({token,result:'confirmed'})
  await assert.rejects(expired,/超时/)
  for (const [result,error] of [['permission',/辅助功能/],['inactive',/选中关联/],['ambiguous',/唯一/],['failed',/无法确认/]]) {
    const pending=moves.request({})
    moves.finish({token:active.token,result})
    await assert.rejects(pending,error)
  }
})

test('native rebind waits for consent, preserves the same ordinary chat, then observes a new turn without its content',async t=>{
  const events=[]
  let wake
  const moves=new DesktopMoves(e=>{events.push(e);wake(e.conversation)})
  const {client,config,calls,dir}=fixture(t,moves)
  const home=join(dir,'library'), root=join(dir,'工程'), folder=join(root,'稿件')
  mkdirSync(folder,{recursive:true})
  const pages=[{data:[{id:'outer',name:'外层',roots:[{path:dir}]},
    {id:'dest',name:'目标',roots:[{path:root}]}]}]
  const thread={name:'同名',threadSource:null,projectId:'outer'}
  config({pages,thread,turns:[turn(1)],fail:'thread/resume',error:'already has an active writer'})
  const app=new Workbench({home,bridge:client})
  app.origin='http://127.0.0.1:12345'
  t.after(()=>app.close())
  await openDraft(app,id)
  const v=app.current, old=v.workspace.folder, original=v.doc.id
  const start=async()=>{
    const shown=new Promise(resolve=>{wake=resolve})
    const done=bind(app,folder)
    const request=await Promise.race([shown,done.then(()=>assert.fail('premature commit'))])
    assert.equal(request.title,thread.name)
    assert.equal(request.project,'目标')
    assert.equal(request.url,v.url)
    assert.equal(v.workspace.folder,old)
    return {token:request.token,done}
  }
  for (const result of ['cancelled','failed','permission','inactive']) {
    const {token,done}=await start()
    moves.finish({token,result})
    if (result==='cancelled') await done
    else await assert.rejects(done,/已保留原文件夹关联/)
    assert.equal(v.workspace.folder,old)
    assert.equal(v.doc.id,original)
    assert.equal(v.task.data.sessions[0].desktop,undefined)
    assert.deepEqual(readdirSync(folder),[])
  }
  const {token,done}=await start()
  moves.finish({token,result:'confirmed'})
  await done
  const session=v.task.data.sessions[0]
  assert.equal(session.id,id)
  assert.equal(v.workspace.folder,folder)
  assert.equal(v.doc.name,'未命名.md')
  assert.equal(session.desktop.pending.turnId,'turn-1')
  assert.equal(session.project.path,root)
  assert.equal(await client.directoryStatus(session,v.task.cwd),'waiting')
  config({pages,thread,turns:[turn(2,'inProgress'),turn(1)]})
  assert.equal(await client.directoryStatus(session,v.task.cwd),'waiting')
  config({pages,thread,turns:[turn(2),turn(1)]})
  assert.equal(await client.directoryStatus(session,v.task.cwd),'mismatch')
  config({pages,thread:{...thread,cwd:root},turns:[turn(2),turn(1)]})
  assert.equal(await client.directoryStatus(session,v.task.cwd),'verified')
  assert.equal(events.length,5)
  assert(calls().every(r=>['initialize','initialized','project/list','thread/list','thread/read','thread/turns/list'].includes(r.method)))
  assert(calls().filter(r=>r.method==='thread/list').every(r=>r.p.archived && r.p.includedThreadIds[0]===id))
  assert(calls().filter(r=>r.method==='thread/turns/list').every(r=>r.p.itemsView==='notLoaded' && r.p.limit===1))
  assert(calls().filter(r=>r.method==='thread/read').every(r=>r.p.includeTurns===false))
})

test('native moves reject ambiguous projects and active turns without invoking the desktop',async t=>{
  const {client,config,dir}=fixture(t,{request(){assert.fail('unsafe menu action')}})
  const project={id:'a',name:'重名',path:dir}
  const data=['a','b'].map(id=>({id,name:'重名',roots:[{path:dir}]}))
  const thread={name:'写作',threadSource:null}
  const run=()=>client.rebind({cwd:dir,folder:dir,project,url:'test',session:{id,kind:'ordinary'}},()=>assert.fail('committed'))
  config({thread,pages:[{data}]})
  await assert.rejects(run(),/唯一/)
  config({thread,pages:[{data:data.slice(0,1)}],turns:[turn(1,'inProgress')]})
  await assert.rejects(run(),{code:'BUSY'})
})

test('a managed native move preserves the private copy and tolerates only the recorded previous project id',async t=>{
  const {client,config,dir,calls}=fixture(t,{async request(){return true}})
  const folder=join(dir,'目标')
  mkdirSync(folder)
  const project={id:'dest',name:'新工程',path:folder}
  const pages=[{data:[{id:'dest',name:'新工程',roots:[{path:folder}]}]}]
  const thread={name:'稿件'}
  const session={id}
  config({pages,thread,turns:[]})
  await client.verify({cwd:dir,threadId:id})
  const start=calls().length
  await client.rebind({cwd:dir,folder,project,url:'test',session},route=>Object.assign(session,route,{projectTag:false}))
  assert.equal(session.desktop.pending.turnId,null)
  assert.equal(await client.verify({cwd:dir,threadId:id,...session,current:true}),'observing')
  config({pages,thread:{...thread,cwd:folder},turns:[turn(1)]})
  assert.equal(await client.directoryStatus(session,dir),'verified')
  delete session.desktop.pending
  assert.equal((await client.read(id)).turns.length,1)
  config({pages,thread:{...thread,cwd:folder,projectId:'other'}})
  await assert.rejects(client.read(id),/所属工程/)
  assert(!calls().slice(start).some(r=>/resume|update|start|inject/.test(r.method)))
})

test('a project replaced during native confirmation cannot take over a folder binding',async t=>{
  const desktop={async request(){
    config({thread,pages:[{data:[{id:'replacement',name:project.name,roots:[{path:dir}]}]}]})
    return true
  }}
  const {client,config,dir}=fixture(t,desktop)
  const project={id:'original',name:'写作',path:dir}
  const thread={name:'稿件',threadSource:null}
  config({thread,pages:[{data:[{...project,roots:[{path:dir}]}]}]})
  await assert.rejects(client.rebind({cwd:dir,folder:dir,project,url:'test',session:{id,kind:'ordinary'}},
    ()=>assert.fail('stale commit')),/无法唯一识别/)
})
