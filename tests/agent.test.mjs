import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { serveAgent, sendAgent } from '../service/agent.mjs'
import { Workbench } from '../service/workbench.mjs'

function run(home,threadId,action,input) {
  return new Promise((resolve,reject)=>{
    const cli=spawn('./bin/forma',action===undefined ? [] : [action],{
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
  const server=await serveAgent(app,home)
  t.after(async()=>{
    server.close()
    await app.close()
    rmSync(home,{recursive:true,force:true})
  })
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
