import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { serveAgent, sendAgent } from '../service/agent.mjs'
import { Workbench } from '../service/workbench.mjs'

function run(home,threadId,action,input,command='./bin/forma') {
  return new Promise((resolve,reject)=>{
    const cli=spawn(command,[].concat(action ?? []),{
      env:{...process.env,FORMA_HOME:home,CODEX_THREAD_ID:threadId}
    })
    let out='',error=''
    cli.on('error',reject)
    cli.stdout.setEncoding('utf8').on('data',part=>{out+=part})
    cli.stderr.setEncoding('utf8').on('data',part=>{error+=part})
    cli.on('close',code=>{
      if (code) return reject(new Error(error))
      try { resolve(JSON.parse(out)) } catch(e) { reject(e) }
    })
    cli.stdin.end(input)
  })
}

test('bundled command uses the calling thread, opens its sidebar and submits edits without an editing URL',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-agent-')))
  const threadId=randomUUID()
  const calls=[]
  const bridge={
    async checkOrdinary(id) { calls.push(id); if (id!==threadId) throw Error('未知会话') },
    async close(){}
  }
  let event
  const app=new Workbench({home,bridge,notify:e=>{event=e;app.visible(app.current)}})
  app.origin='http://127.0.0.1:1234'
  let server
  t.after(async()=>{
    server?.close()
    await app.close()
    rmSync(home,{recursive:true,force:true})
  })
  server=await serveAgent(app,home)
  const agent=server.address()
  assert.equal(statSync(agent).mode & 0o777,0o600)
  writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent}))
  const cli=(op,input)=>run(home,threadId,op,input)
  await assert.rejects(run(home,'','open'),/Codex/)
  await assert.rejects(cli('read'),/打开/)
  const info=await cli()
  assert.equal(info.visible,true)
  assert.equal(info.kind,'ordinary')
  assert.equal(event.event,'openWorkbench')
  assert.equal(new URL(event.url).pathname,'/'+threadId)
  const firstId=event.docId
  assert.equal((await cli('open')).visible,true)
  assert.equal(event.docId,firstId)
  assert.equal(app.list().drafts.length,0)
  assert.equal(app.state(app.current).empty,true)
  await assert.rejects(cli(['open','C']),/C/)
  assert.equal(app.current.doc.id,firstId)
  const create={documentId:firstId,name:'未命名'}
  await app.request(app.current,'create',create)
  await assert.rejects(app.request(app.current,'create',create),{status:409})
  assert.equal(app.list().drafts.length,1)
  const {version,text}=await cli('read')
  assert.equal(text,'')
  const payload=JSON.stringify({threadId:randomUUID(),action:'save',version,edits:[{before:'',after:'新段落。'}]})
  const result=await cli('suggest',payload)
  assert.equal(result.added,1)
  assert.equal((await cli('status')).pending,1)
  assert(calls.every(id=>id===threadId))
  assert(!JSON.stringify({info,result}).includes(app.current.key))
  await assert.rejects(cli('suggest','bad json'),/JSON/)
  await assert.rejects(sendAgent(agent,{action:'decide',threadId,decision:'accept'}),/不支持/)
  assert.equal(readFileSync(app.current.doc.path,'utf8'),'')
  assert.equal(app.state(app.current).suggestions[0].after,'新段落。')
})

test('Skill and direct launch select the named file, preserve it on reopen and leave missing targets alone',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-launch-')))
  const home=join(root,'profile'), folder=join(root,'任务'), threadId=randomUUID()
  const events=[]
  const bridge={async checkOrdinary(id){assert.equal(id,threadId)},async close(){}}
  const app=new Workbench({home,bridge,notify:event=>{
    const key=new URL(event.browserUrl).pathname.split('/')[2]
    const view=app.resolveView(key)
    events.push(app.pageState(view,key,true).then(async state=>{
      await app.pageState(view,key,true,state.id)
      return state
    }))
  }})
  app.origin='http://127.0.0.1:1234'
  let server
  t.after(async()=>{
    server?.close()
    await app.close()
    rmSync(root,{recursive:true,force:true})
  })
  // Exercise the Skill's actual argument handling with only the app location
  // redirected to this checkout. Never start or connect to the installed app.
  const script=readFileSync('./skills/forma/scripts/forma','utf8')
    .replace('/Applications/Forma.app/Contents/Resources/bin/forma','./bin/forma')
  assert(script.includes('cli=./bin/forma'))
  const launcher=join(root,'skill')
  writeFileSync(launcher,script,{mode:0o700})
  const skill=(...args)=>run(home,threadId,args,undefined,launcher)
  const direct=(...args)=>run(home,threadId,args)
  server=await serveAgent(app,home)
  writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent:server.address()}))
  const a='A.md', b='资料 1/B.md'
  mkdirSync(join(folder,'资料 1'),{recursive:true})
  writeFileSync(join(folder,a),'原文 A\r\n')
  writeFileSync(join(folder,b),'\uFEFF原文 B')
  const files=()=>readdirSync(folder,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
    .map(e=>[join(e.parentPath,e.name),readFileSync(join(e.parentPath,e.name))])
  const original=files()
  const owner=app.library.open({path:join(folder,a)},threadId)
  app.library.select(owner,{folder,activeId:null,members:[owner.id]})
  const view=app.view(owner)
  assert(view.doc.empty)
  await assert.rejects(skill('open','C.md'),/C\.md/)
  await assert.rejects(direct('open',' '),/文档名/)
  await assert.rejects(direct('open',a,b),/用法/)
  assert(view.doc.empty)
  assert.equal(events.length,0)
  const checkB=async info=>{
    assert.equal(info.visible,true)
    assert.equal(info.directory,'资料 1')
    assert.equal(info.document,'B.md')
    const page=await events.at(-1)
    assert.equal(page.name,'B.md')
    assert.equal(page.text,'原文 B')
    assert.equal(app.current.doc.path,join(folder,b))
    assert.deepEqual(files(),original)
    assert.equal(app.list().drafts.length,0)
  }
  await checkB(await skill('open',b))
  assert.equal((await direct('open',a)).document,a)
  assert.equal((await events.at(-1)).name,a)
  await checkB(await skill('open','B'))
  for (const launch of [skill,direct,skill,direct]) await checkB(await launch())
  const count=events.length
  await assert.rejects(direct('open','C.md'),/C\.md/)
  assert.equal(events.length,count)
  await checkB(await direct('status'))
})

test('a visible page for a different file cannot confirm a named launch',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-launch-status-')))
  const threadId=randomUUID(), calls=[]
  let server
  t.after(()=>{server?.close();rmSync(home,{recursive:true,force:true})})
  server=await serveAgent({fromThread(request){
    calls.push(request)
    return request.action==='open' ? {document:'B.md',directory:'一',opening:true} :
      {document:'B.md',directory:'二',visible:true}
  }},home)
  writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent:server.address()}))
  await assert.rejects(run(home,threadId,['open','一/B.md']),/切换文档/)
  assert.deepEqual(calls,[{threadId,action:'open',name:'一/B.md'},{threadId,action:'status'}])
})

test('CLI reopens a menu-created read-only session with its original document and pending edit after restart',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-bound-')))
  const bridge={
    async create(){ return randomUUID() },
    async verify(){ return true },
    async checkOrdinary(){ throw Error('这是 Forma 专用只读会话。') },
    async read(){ return {busy:false,turns:[]} },
    async close(){}
  }
  let event,server
  let app=new Workbench({home,bridge})
  app.origin='http://127.0.0.1:1234'
  t.after(async()=>{
    server?.close()
    await app.close()
    rmSync(home,{recursive:true,force:true})
  })
  const first=await app.command({action:'new'})
  const {doc}=app.current
  const threadId=doc.data.current
  doc.suggest(doc.synced,[{before:'',after:'待审草稿'}])
  await app.command({action:'new'})
  await app.close()

  app=new Workbench({home,bridge,notify:e=>{event=e;app.visible(app.current)}})
  app.origin='http://127.0.0.1:1234'
  server=await serveAgent(app,home)
  writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent:server.address()}))
  const info=await run(home,threadId,'open')
  assert.deepEqual(info,{document:doc.name,kind:'readonly',visible:true,pending:1})
  assert.deepEqual(await run(home,threadId,'status'),info)
  assert.equal(event.event,'openWorkbench')
  assert.equal(event.docId,first.docId)
  assert.equal(new URL(event.url).pathname,'/'+threadId)
  assert.equal(new URL(event.url).searchParams.get('browserUrl'),app.current.url)
  assert.equal(app.list().drafts.length,2)
  assert.equal(app.current.doc.data.sessions.length,1)
  assert.notEqual(app.current.session.kind,'ordinary')
  assert.equal(readFileSync(doc.path,'utf8'),'')
})
