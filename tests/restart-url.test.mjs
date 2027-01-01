import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'

async function setup(t) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-restart-')))
  const ordinary=randomUUID(), created=[]
  const bridge={
    async checkOrdinary(id){ assert.equal(id,ordinary) },
    async create(){ const id=randomUUID(); created.push(id); return id },
    async verify({threadId}){ assert(created.includes(threadId)) },
    async read(){ return {busy:false,turns:[]} },
    async close(){}
  }
  let app, server
  async function stop() {
    if (server) {
      await new Promise(resolve=>{ server.close(resolve); server.closeAllConnections() })
      server=null
    }
    await app?.close()
  }
  async function start(startServer=serve) {
    await stop()
    app=new Workbench({home,bridge})
    server=await startServer(app)
    return app
  }
  t.after(async()=>{ await stop(); rmSync(home,{recursive:true,force:true}) })
  return {app:await start(),restart:start,ordinary,created,bridge}
}

async function refresh(url) {
  const html=await fetch(url,{headers:{Connection:'close'}})
  assert.equal(html.status,200)
  assert.match(html.headers.get('content-type'),/^text\/html/)
  await html.text()
  const state=await fetch(url+'state?visible=1',{headers:{Connection:'close'}})
  assert.equal(state.status,200)
  return state.json()
}

test('refreshing the same two URLs after restart restores their own documents and chats without opening either again',async t=>{
  const {app,restart,ordinary,created}=await setup(t)
  await app.fromThread({action:'open',threadId:ordinary})
  const first=app.current.url
  const sibling=await app.request(app.current,'create',{documentId:app.current.doc.id,name:'正文'})
  await app.request(app.current,'save',{documentId:sibling.id,version:sibling.version,text:'第一项任务'})
  const second=await app.command({action:'newDraft'})
  assert.notEqual(first,second.browserUrl)
  for (let i=0;i<2;i++) {
    const next=await restart()
    assert.equal(next.origin,app.origin)
    const a=await refresh(first)
    assert.equal(a.id,sibling.id)
    assert.equal(a.folder,sibling.folder)
    assert.equal(a.text,'第一项任务')
    assert.equal(a.session.kind,'ordinary')
    assert.equal(a.session.url,sibling.session.url)
    const b=await refresh(second.browserUrl)
    assert.equal(b.id,second.docId)
    assert.equal(b.text,'')
    assert.equal(b.session.url,second.url)
    await next.command({action:'browser',docId:second.docId})
    assert.equal((await refresh(first)).id,sibling.id)
    assert.equal(next.list().currentId,second.docId)
    assert.equal((await next.command({action:'browser'})).browserUrl,second.browserUrl)
    assert.equal(next.list().drafts.length,2)
    assert.equal(created.length,1)
  }
})

test('old sidebar and browser pages can recover without reordering recent files after restart',async t=>{
  const {app,ordinary,restart}=await setup(t)
  await app.fromThread({action:'open',threadId:ordinary})
  const task=app.current
  const sibling=await app.request(task,'create',{documentId:task.doc.id,name:'另一篇'})
  const older=await app.command({action:'newDraft'})
  const latest=await app.command({action:'newDraft'})
  const recent=app=>app.list().recent.map(d=>d.id)
  const before=recent(app)
  assert.equal(before[0],latest.docId)
  const next=await restart()
  assert.equal((await refresh(older.browserUrl)).id,older.docId)
  assert.equal((await refresh(task.url)).id,sibling.id)
  assert.deepEqual(recent(next),before)
  const again=await restart()
  assert.deepEqual(recent(again),before)
  assert.equal((await again.fromThread({action:'read',threadId:ordinary})).document,sibling.name)
  assert.deepEqual(recent(again),before)
  await again.fromThread({action:'open',threadId:ordinary})
  assert.equal(recent(again)[0],sibling.id)
})

test('concurrent profiles stay separate and reject foreign and unknown workbench keys after restart',async t=>{
  const left=await setup(t), right=await setup(t)
  const {browserUrl,url}=await left.app.command({action:'newDraft'})
  const other=await right.app.command({action:'newDraft'})
  assert.notEqual(left.app.origin,right.app.origin)
  const next=await left.restart()
  assert.equal(next.origin,left.app.origin)
  for (const path of [new URL(other.browserUrl).pathname,'/d/'+randomUUID().replaceAll('-','')+'/','/d/invalid/']) {
    assert.equal((await fetch(next.origin+path+'state?visible=1')).status,404)
  }
  assert.equal((await fetch(browserUrl,{headers:{Origin:right.app.origin}})).status,403)
  assert.equal((await refresh(browserUrl)).session.url,url)
  assert.equal((await refresh(other.browserUrl)).id,other.docId)
})

test('refresh never falls back to the original task document or a new draft if the selected sibling disappeared',async t=>{
  const {app,restart,ordinary,created}=await setup(t)
  await app.fromThread({action:'open',threadId:ordinary})
  const url=app.current.url, original=app.current.doc.path
  await app.request(app.current,'create',{documentId:app.current.doc.id,name:'已移走'})
  const selected=app.current.doc.path
  unlinkSync(selected)
  const next=await restart()
  assert.equal(next.origin,app.origin)
  const state=await fetch(url+'state?visible=1')
  assert(state.status>=400 && state.status<500)
  assert(existsSync(original))
  assert(!existsSync(selected))
  assert.equal(next.list().drafts.length,1)
  assert.equal(created.length,0)
})

test('refreshing an offline workbench does not create a chat when Codex becomes available',async t=>{
  const {app,restart,bridge,created}=await setup(t)
  const create=bridge.create
  bridge.create=async()=>{ throw Error('Codex 未连接。') }
  const {browserUrl,docId}=await app.command({action:'newDraft'})
  bridge.create=create
  const next=await restart()
  assert.equal(next.origin,app.origin)
  assert.equal((await refresh(browserUrl)).id,docId)
  assert.equal(created.length,0)
  assert.equal(next.list().drafts.length,1)
})

test('a tab left open during restart can save without first reloading and cannot overwrite newer edits',async t=>{
  const {app,restart,ordinary}=await setup(t)
  await app.fromThread({action:'open',threadId:ordinary})
  const v=app.current, url=v.url
  await app.request(v,'renamefolder',{previous:v.workspace.name,documentId:v.doc.id,name:'周报'})
  const before=await app.request(v,'renamedocument',{previous:v.doc.name,documentId:v.doc.id,name:'正文'})
  const file=v.doc.path
  const save=text=>fetch(url+'save',{
    method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json',Connection:'close'},
    body:JSON.stringify({documentId:before.id,version:before.version,text})
  })
  await restart()
  assert.equal((await save('重启时输入的内容')).status,200)
  const next=await restart()
  assert.equal((await save('过期内容')).status,409)
  assert.equal(readFileSync(file,'utf8'),'重启时输入的内容')
  const state=await refresh(url)
  assert.equal(state.folder,'周报')
  assert.equal(state.name,'正文.md')
  assert.equal(next.current.url,url)
})

test('a busy pinned port reports a startup error without changing the private address book',async t=>{
  const {app,restart}=await setup(t)
  const {browserUrl}=await app.command({action:'newDraft'})
  const home=app.library.home, file=join(home,'workbench.json')
  const original=readFileSync(file,'utf8')
  assert.equal(statSync(file).mode & 0o777,0o600)
  const key=new URL(browserUrl).pathname.split('/')[2]
  assert(!JSON.stringify(app.list()).includes(key))
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../service/main.mjs',import.meta.url))],
    {env:{...process.env,FORMA_HOME:home},encoding:'utf8',timeout:5000})
  assert.equal(result.status,1,result.stderr)
  const error=JSON.parse(result.stdout)
  assert.equal(error.event,'startupError')
  assert(error.message.includes(new URL(app.origin).port))
  assert.match(error.message,/已被占用/)
  assert.equal(readFileSync(file,'utf8'),original)
  assert.equal((await restart()).origin,app.origin)
  assert.equal((await refresh(browserUrl)).id,app.current.doc.id)
})

test('a saved address cannot open an archived task or get reassigned to the next draft',async t=>{
  const {app,restart}=await setup(t)
  const {browserUrl}=await app.command({action:'newDraft'})
  writeFileSync(app.library.indexPath,'[]')
  const next=await restart()
  assert.equal((await fetch(browserUrl)).status,404)
  const other=await next.command({action:'newDraft'})
  assert.notEqual(other.browserUrl,browserUrl)
  assert.equal((await fetch(browserUrl+'state')).status,404)
})

test('the page and state identify code updates separately from restarts and document edits',async t=>{
  const {app,restart}=await setup(t)
  const {browserUrl}=await app.command({action:'newDraft'})
  const readBuild=async()=>{
    const page=await fetch(browserUrl,{headers:{Connection:'close'}})
    const id=(await page.text()).match(/<meta name="forma-build" content="([a-f0-9]{32})">/)?.[1]
    assert(id)
    const state=await refresh(browserUrl)
    assert.equal(state.buildId,id)
    return state
  }
  const original=await readBuild()
  await app.request(app.current,'save',{documentId:original.id,version:original.version,text:'文档修订'})
  await restart()
  const edited=await readBuild()
  assert.notEqual(edited.version,original.version)
  assert.equal(edited.buildId,original.buildId)

  // Simulate two installs with the same release number, on an isolated copy.
  const root=join(app.library.home,'test-bundle')
  for (const dir of ['service','web']) cpSync(new URL('../'+dir,import.meta.url),join(root,dir),{recursive:true})
  const bundle=await import(join(root,'service/http.mjs'))
  appendFileSync(join(root,'web/styles.css'),'\n/* revised */')
  await restart(bundle.serve)
  const styled=await readBuild()
  assert.notEqual(styled.buildId,edited.buildId)
  appendFileSync(join(root,'service/workbench.mjs'),'\n// revised')
  await restart(bundle.serve)
  const updated=await readBuild()
  assert.notEqual(updated.buildId,styled.buildId)
  assert.equal(updated.version,edited.version)
})
