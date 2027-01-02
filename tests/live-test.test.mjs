import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {spawnSync,execFileSync} from 'node:child_process'
import {configure,script} from '../scripts/configure-cleanup.mjs'
import {ordinaryRegistration,removeProject,sideRegistration} from '../scripts/live-project.mjs'
import {ordinaryTestProject} from '../scripts/live-test.mjs'

test('cleanup configuration preserves setup and actions, and does not replace a custom cleanup',()=>{
  const old="[setup]\nscript = 'echo setup'\n[[actions]]\nname = 'Run'"
  const result=configure(old)
  assert(result.startsWith(old))
  assert(result.includes('[cleanup]'))
  assert.equal(configure(result),result)
  assert.throws(()=>configure(old+"\n[cleanup]\nscript = 'echo keep'"))
})

// Real loopback service in a temporary process. Never connect to a Codex account.
function fixture(t) {
  const base=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-live-regression-')))
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}))
  const tree=join(base,'tree a'),other=join(base,'tree b')
  for (const dir of [tree,other]) fs.mkdirSync(dir)
  const env={...process.env,TMPDIR:base,CODEX_SOURCE_TREE_PATH:resolve('.')}
  const run=(mode,cwd=tree)=>{
    const body=`import {withLiveTest,cleanupWorktree} from ${JSON.stringify(new URL('../scripts/live-test.mjs',import.meta.url).href)}
      import fs from 'node:fs'
      import assert from 'node:assert/strict'
      await withLiveTest(async ({app,root,home,stopService})=>{
        console.log(JSON.stringify({root,origin:app.origin}))
        assert(fs.existsSync(home))
        if ('${mode}'==='crash') process.exit(52)
        await assert.rejects(cleanupWorktree(),/保留/)
        if ('${mode}'==='fail') throw Error('intentional failure')
        await stopService()
        await assert.rejects(fetch(app.origin))
        assert(fs.existsSync(home))
      })`
    const result=spawnSync(process.execPath,['--input-type=module','-e',body],{env,cwd,encoding:'utf8'})
    assert.equal(result.status,mode==='crash'?52:mode==='fail'?1:0,result.stderr)
    if (mode==='fail') assert.match(result.stderr,/intentional failure/)
    return JSON.parse(result.stdout.split('\n')[0])
  }
  const clean=(dir=tree,ok=true)=>{
    const result=spawnSync('/bin/sh',['-c',script],{env:{...env,CODEX_WORKTREE_PATH:dir},cwd:other,encoding:'utf8'})
    assert.equal(result.status===0,ok,result.stderr)
  }
  return {run,clean,tree,other}
}

test('normal return and exception close the temporary server and remove its profile',async t=>{
  const {run}=fixture(t)
  for (const mode of ['ok','fail']) {
    const {root,origin}=run(mode)
    assert(!fs.existsSync(root))
    await assert.rejects(fetch(origin))
  }
})

test('cleanup script handles interrupted runs independently, rejects replaced roots and can repeat',t=>{
  const {run,clean,other,tree}=fixture(t)
  const a=run('crash').root,b=run('crash',other).root
  fs.renameSync(a,a+'.saved')
  fs.symlinkSync(b,a)
  clean(tree,false)
  assert(fs.existsSync(b))
  fs.unlinkSync(a)
  fs.renameSync(a+'.saved',a)
  clean()
  clean()
  assert(!fs.existsSync(a))
  assert(fs.existsSync(b))
  clean(other)
  assert(!fs.existsSync(b))
})

test('missing and damaged registration cannot authorize deleting files',t=>{
  const {run,clean,tree}=fixture(t)
  const a=run('crash').root,file=a+'.json'
  const data=JSON.parse(fs.readFileSync(file))
  fs.unlinkSync(file)
  clean(tree,false)
  assert(fs.existsSync(a))
  fs.writeFileSync(file,JSON.stringify({...data,owner:'wrong'}),{mode:0o600})
  clean(tree,false)
  assert(fs.existsSync(a))
  fs.writeFileSync(file,JSON.stringify({...data,project:undefined}))
  clean(tree,false)
  assert(fs.existsSync(a))
  fs.writeFileSync(file,JSON.stringify(data))
  clean()
  assert(!fs.existsSync(a))
})

function scenario(options={}) {
  const project={id:'p',name:'Temporary',roots:[{path:'/test'}],metadata:{formaTest:'token'}}
  const thread={id:'t',projectId:'p',threadSource:'forma-doc:copy',cwd:'/test',ephemeral:false}
  const record={id:'p',name:project.name,roots:['/test'],token:'token',threads:[{id:'t',source:thread.threadSource}]}
  const changes=[]
  let archived=false
  const client={async call(method,p){
    if (method==='project/read') return {project:{...project,...options.project}}
    if (method==='thread/list') {
      if (options.error) throw Error('lookup failed')
      if (p.cursor) return {data:[{...thread,id:'unknown'}]}
      return {data:!options.empty && archived===p.archived?[thread]:[],
        nextCursor:options.extra===p.archived || options.late && archived?'2':null}
    }
    if (method==='thread/read') return {thread:{...thread,...options.thread}}
    if (method==='thread/turns/list') return {data:options.busy?[{status:'inProgress'}]:[]}
    if (method==='thread/archive') archived=!options.lost
    changes.push(method)
  }}
  const indexed=()=>options.index??[{id:'t',archived:Number(archived),cwd:thread.cwd,source:thread.threadSource}]
  return {changes,run:()=>removeProject(client,record,indexed)}
}

test('archive must be verified before deleting the registered project, even for an unlisted first turn',async()=>{
  for (const empty of [false,true]) {
    const {run,changes}=scenario({empty})
    await run()
    assert.deepEqual(changes,['thread/archive','project/delete'])
  }
})

test('ordinary test creation requires explicit opt-in and the exact registered project root',()=>{
  const project={id:'p',path:'/test'}, options={cwd:project.path,project}
  const target=(enabled,params=options)=>ordinaryTestProject(enabled,'p',['/test','/second'],params)
  for (const flag of [undefined,false,1,'true']) assert.throws(()=>target(flag),/明确启用/)
  for (const params of [{cwd:'/second',project},{cwd:'/test',project:{...project,id:'other'}},
    {cwd:'/elsewhere',project:{...project,path:'/elsewhere'}},{cwd:'/test'}]) {
    assert.throws(()=>target(true,params),/临时工程/)
  }
  const result=target(true)
  project.path='/elsewhere'
  assert.deepEqual(result,{id:'p',path:'/test'})
})

test('ordinary test registration checks the created main chat once without reading its messages',async()=>{
  const project={id:'p',path:'/test'},id='t'
  const metadata={id,projectId:'p',cwd:'/test',threadSource:'user',ephemeral:false,forkedFromId:null}
  const register=async change=>{
    const requests=[]
    const entry=await ordinaryRegistration({async call(method,p){
      requests.push([method,p])
      return {thread:{...metadata,...change}}
    }},project,id)
    assert.deepEqual(requests,[['thread/read',{threadId:id,includeTurns:false}]])
    return entry
  }
  for (const source of ['user',null]) {
    assert.deepEqual(await register({threadSource:source}),{id,kind:'ordinary',source,cwd:'/test'})
  }
  for (const change of [{id:'other'},{projectId:'other'},{cwd:'/second'},{threadSource:'forma-doc:copy'},
    {threadSource:'other'},{ephemeral:true},{parentThreadId:'parent'},{attachedToThreadId:'parent'},
    {source:{subAgent:{}}},{forkedFromId:'parent'}]) await assert.rejects(register(change),/归属|来源/)
})

test('ordinary test cleanup verifies both empty main chats, including an already archived one',async()=>{
  const roots=['/test','/second']
  const project={id:'p',name:'Temporary',metadata:{formaTest:'token'},roots:roots.map(path=>({path}))}
  const threads=roots.map((cwd,i)=>({id:'t'+i,kind:'ordinary',source:i?null:'user',cwd}))
  const record={id:'p',name:project.name,token:'token',roots,threads}
  for (const change of [{cwd:'/second'},{source:null},{id:'foreign'},{archived:1},null]) {
    const changes=[]
    const indexed=()=>threads.map(({id,source,cwd},i)=>({id,source,cwd,archived:Number(i===1||changes.includes(id)),
      ...(!i && change)}))
    const client={async call(method,{threadId,archived}){
      if (method==='project/read') return {project}
      const thread={id:'t0',projectId:'p',cwd:'/test',threadSource:'user',forkedFromId:null,ephemeral:false}
      if (method==='thread/list') return {data:!archived && change?.archived?[thread]:[]}
      if (method==='thread/read') return {thread}
      if (method==='thread/turns/list') return {data:[]}
      if (method==='thread/archive') return changes.push(threadId)
      assert.equal(method,'project/delete')
      changes.push(method)
    }}
    if (change) {
      await assert.rejects(removeProject(client,record,indexed))
      assert.deepEqual(changes,[])
    } else {
      await assert.rejects(removeProject(client,{...record,threads:[{...threads[0],kind:undefined}]},indexed),/登记/)
      await removeProject(client,record,indexed)
      assert.deepEqual(changes,['t0','project/delete'])
    }
  }
})

test('register only the explicit native side chat forked from the registered read-only main chat',async()=>{
  const main={id:'main',source:'forma-doc:copy'}, cwd='/test'
  const source={id:main.id,threadSource:main.source,projectId:'p',cwd,ephemeral:false}
  const side={...source,id:'side',threadSource:'user',attachedToThreadId:main.id,forkedFromId:main.id}
  const reads=[]
  const client={async call(method,{threadId,includeTurns}){
    assert.equal(method,'thread/read')
    assert.equal(includeTurns,false)
    reads.push(threadId)
    return {thread:threadId===main.id ? source : side}
  }}
  const threads=[main]
  const register=(parent=main.id,id=side.id)=>sideRegistration(client,'p',[cwd,'/other'],threads,parent,id)
  await assert.rejects(register('unknown'),/登记/)
  await assert.rejects(register(main.id,main.id),/登记/)
  assert.deepEqual(reads,[])
  const entry=await register()
  assert.deepEqual(entry,{id:side.id,source:'user',cwd,parent:main.id})
  assert.deepEqual(reads,[main.id,side.id])
  for (const change of [{attachedToThreadId:'other'},{forkedFromId:null},{forkedFromId:'other'},
      {threadSource:main.source},{ephemeral:true},{cwd:'/other'},{projectId:'other'}]) {
    const before={...side}
    Object.assign(side,change)
    await assert.rejects(register(),/归属/)
    Object.assign(side,before)
  }
  source.threadSource='user'
  await assert.rejects(register(),/归属/)
  threads.push(entry)
  await assert.rejects(register(side.id,'third'),/登记/)
})

test('only registered side chats with the original main chat can be archived, before their parent',async()=>{
  const source='forma-doc:copy', cwd='/test'
  const project={id:'p',name:'Temporary',roots:[{path:cwd}],metadata:{formaTest:'token'}}
  const main={id:'main',source}, side={id:'side',source:'user',parent:main.id,cwd}
  const record={id:project.id,name:project.name,roots:[cwd],token:'token',threads:[main,side]}
  for (const change of [{attachedToThreadId:'other'},{threadSource:'other'},{ephemeral:true},
      {cwd:'/outside'},{projectId:'other'},{forkedFromId:'other'},{forkedFromId:null},null]) {
    const changes=[]
    const indexed=()=>record.threads.map(({id,source})=>({id,source,cwd,archived:Number(changes.includes(id))}))
    const client={async call(method,{threadId}){
      if (method==='project/read') return {project}
      if (method==='thread/list' || method==='thread/turns/list') return {data:[]}
      if (method==='thread/read') return {thread:{id:threadId,projectId:project.id,threadSource:source,cwd,
        ephemeral:false,...(threadId===side.id && {threadSource:side.source,attachedToThreadId:main.id,forkedFromId:main.id,...change})}}
      if (method==='thread/archive') return changes.push(threadId)
      assert.equal(method,'project/delete')
      changes.push(method)
    }}
    if (change) {
      await assert.rejects(removeProject(client,record,indexed),/归属/)
      assert.deepEqual(changes,[])
    } else {
      await assert.rejects(removeProject(client,{...record,threads:[side]},indexed),/登记/)
      await assert.rejects(removeProject(client,{...record,threads:[main]},indexed),/另有会话/)
      await removeProject(client,record,indexed)
      assert.deepEqual(changes,['side','main','project/delete'])
      changes.length=0
      side.source=main.source
      await removeProject(client,record,indexed)
      assert.deepEqual(changes,['side','main','project/delete'])
    }
  }
})

test('foreign, busy, changed or unverifiable members protect the whole project',async()=>{
  for (const options of [{extra:true},{extra:false},{error:true},{busy:true},{index:[{id:'other'}]},
    {project:{metadata:{}}},{project:{roots:[{path:'/outside'}]}},{thread:{threadSource:'other'}}]) {
    const {run,changes}=scenario(options)
    await assert.rejects(run())
    assert.deepEqual(changes,[])
  }
  for (const options of [{late:true},{lost:true}]) {
    const {run,changes}=scenario(options)
    await assert.rejects(run())
    assert.deepEqual(changes,['thread/archive'])
  }
})

const setup="[setup]\nscript = '''\necho ready\n# example\n[cleanup]\nscript = \"\"\n'''\n"
const actions="\n[[actions]]\nname = 'Cleanup'\ncommand = '''\necho manual\n[cleanup]\nscript = \"\"\n'''\n\n[[actions]]\nname = 'Build'\ncommand = 'echo build'\n"
const installed="'''\n"+script+"'''"

test('configure a linked checkout without a prior selection twice, preserving another selection',t=>{
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-env-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const source=join(root,'source'),tree=join(root,'linked')
  const git=(...args)=>execFileSync('git',['-C',source,...args],{encoding:'utf8',stdio:'pipe'}).trim()
  const file=join(source,'.codex','environments','environment.toml')
  fs.mkdirSync(join(source,'.codex','environments'),{recursive:true})
  fs.writeFileSync(file,"[setup]\nscript = 'echo original'")
  git('init','-q')
  git('-c','user.name=Test','-c','user.email=test@example.org','-c','commit.gpgSign=false','commit','--allow-empty','-m','base')
  git('worktree','add','--detach',tree)
  const config=join(git('-C',tree,'rev-parse','--absolute-git-dir'),'config.worktree')
  const key='codex.localEnvironmentConfigPath'
  const install=()=>spawnSync(process.execPath,[resolve('scripts/configure-cleanup.mjs')],{cwd:tree,encoding:'utf8'})
  for (let i=0;i<2;i++) {
    const result=install()
    assert.equal(result.status,0,result.stderr)
    assert.equal(git('config','--file',config,'--get',key),file)
  }
  assert.equal(fs.readFileSync(file,'utf8'),configure("[setup]\nscript = 'echo original'"))
  const copy=join(tree,'.codex','environments','environment.toml')
  fs.mkdirSync(join(tree,'.codex','environments'),{recursive:true})
  fs.writeFileSync(copy,"[setup]\nscript = 'echo local'")
  git('config','--file',config,key,copy)
  assert.equal(install().status,0)
  assert.equal(git('config','--file',config,'--get',key),copy)
  assert.equal(fs.readFileSync(copy,'utf8'),configure("[setup]\nscript = 'echo local'"))
  // An incompatible selected copy must also prevent a partial main-file repair.
  const blank=setup+'[cleanup]\nscript = ""\n'+actions
  const custom=setup+"[cleanup]\nscript = 'keep me'\n"+actions
  fs.writeFileSync(file,blank)
  fs.writeFileSync(copy,custom)
  assert.notEqual(install().status,0)
  assert.equal(fs.readFileSync(file,'utf8'),blank)
  assert.equal(fs.readFileSync(copy,'utf8'),custom)
  fs.writeFileSync(copy,blank)
  const expected=setup+'[cleanup]\nscript = '+installed+'\n'+actions
  for (let i=0;i<2;i++) {
    const result=install()
    assert.equal(result.status,0,result.stderr)
    for (const path of [file,copy]) assert.equal(fs.readFileSync(path,'utf8'),expected)
    assert.equal(git('config','--file',config,'--get',key),copy)
  }
  git('config','--file',config,key,'other')
  assert.notEqual(install().status,0)
  assert.equal(git('config','--file',config,'--get',key),'other')
})

test('repair only the blank cleanup value before actions, without reading shell text as TOML',()=>{
  const header=setup+"\n[cleanup] # automatic\n  script  =  "
  const suffix="  # preserve\n"+actions
  for (const empty of ['""',"''",'"  \t"','"\\n\\t"',"'''\n  \n'''",'"""\n\t"""','"""\\r\\n"""']) {
    const result=configure(header+empty+suffix)
    assert.equal(result,header+installed+suffix)
    assert.equal(configure(result),result)
  }
})

test('a manual Cleanup action cannot replace an absent automatic script',()=>{
  for (const text of [setup+actions,setup+'[cleanup]\n# empty\n'+actions]) {
    const result=configure(text)
    assert(result.includes(actions))
    assert(result.includes('script = '+installed))
    assert.equal(configure(result),result)
  }
})

test('keep CRLF, reject custom or ambiguous cleanup without changing other blocks',()=>{
  const header=setup+'[cleanup]\n'
  const crlf=text=>text.replaceAll('\n','\r\n')
  const result=configure(crlf(header+'script = ""\n'+actions))
  assert.equal(result,crlf(header+'script = '+installed+'\n'+actions))
  assert.equal(configure(result),result)
  for (const body of ["script = 'echo custom'", "script = '''\n# custom\n'''",
    'script = ""\nscript = "keep"', 'script = ""\n[cleanup]\nscript = ""',
    'script = """\nunfinished', 'script = false', "script = '\\n'", 'script = "\\\\n"']) {
    assert.throws(()=>configure(header+body+'\n'+actions))
  }
})
