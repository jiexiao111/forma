import test from 'node:test'
import assert from './workbench-assert.mjs'
import { mkdtempSync, rmSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'
import { revision } from '../service/review.mjs'

async function setup(t,network=false) {
  const home=realpathSync(mkdtempSync(path.join(os.tmpdir(),'forma-http-')))
  const events=[],returns=new Map()
  const bridge={
    create:async()=>randomUUID(),
    verify:async()=>true,
    read:async id=>({busy:false,turns:returns.get(id)||[]}),
    close:async()=>{}
  }
  const app=new Workbench({home,bridge,notify:e=>events.push(e),timeout:75})
  const server=network ? await serve(app):null
  if (!network) app.origin='http://127.0.0.1'
  t.after(async()=>{await app.close();server?.close();server?.closeAllConnections();rmSync(home,{recursive:true,force:true})})
  return {app,events,returns,bridge}
}
const post=(url,body,origin=new URL(url).origin)=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify(body)})
const thread=info=>new URL(info.url).pathname.substring(1)

test('native launch creates a document-specific deep link and confirms the visible panel',async t=>{
  const {app,events}=await setup(t,true)
  const info=await app.command({action:'new'})
  assert.equal(new URL(info.url).searchParams.get('browserUrl'),info.browserUrl)
  const root=info.browserUrl
  const result=await fetch(root+'state?visible=1').then(r=>r.json())
  assert.equal(result.session.url,info.url)
  assert.equal(result.text,'')
  assert(!JSON.stringify(result).includes(app.library.home))
  const updated=await (await post(root+'save',{documentId:result.id,text:'新增的正文。',version:result.version})).json()
  assert.equal(updated.text,'新增的正文。')
  assert.equal(readFileSync(info.drafts[0].path,'utf8'),updated.text)
  assert.equal((await post(root+'save',{documentId:result.id,text:'过期',version:result.version})).status,409)
  assert.equal((await app.command({action:'browser',docId:info.docId})).url,root)
  await delay(120)
  assert.equal(events.length,0)
})
test('a save acknowledges its exact file version across BOM, CRLF and unchanged text',async t=>{
  const {app}=await setup(t,true)
  const {browserUrl:url}=await app.command({action:'new'})
  const {doc}=app.current
  const save=async (version,text)=>{
    const response=await post(url+'save',{documentId:doc.id,version,text})
    assert.equal(response.status,200)
    return response.json()
  }
  const raw='\uFEFF第一段\r\n第二段'
  const first=await save(doc.state().version,raw)
  assert.equal(first.text,'第一段\n第二段')
  assert.equal(readFileSync(doc.path,'utf8'),raw)
  const same=await save(first.version,first.text)
  assert.equal(same.version,first.version)
  const next=await save(same.version,same.text+'\n第三段')
  assert.notEqual(next.version,first.version)
  assert.equal(next.version,doc.state().version)
  assert.equal(readFileSync(doc.path,'utf8'),raw+'\r\n第三段')
})
test('an external edit after writing must not become the next autosave base',async t=>{
  const {app}=await setup(t,true)
  const {browserUrl:url}=await app.command({action:'new'})
  const {doc}=app.current
  doc.save({version:doc.state().version,text:'周二\n手写段落'})
  doc.suggest(doc.synced,[{before:'周二',after:'星期二'}],doc.data.current)
  const {id,version,suggestions}=doc.state()
  const save=doc.save.bind(doc), external='周三\n手写段落'
  t.mock.method(doc,'save',body=>{
    const result=save(body)
    assert.equal(readFileSync(doc.path,'utf8'),body.text)
    writeFileSync(doc.path,external)
    return result
  },{times:1})
  const response=await post(url+'save',{documentId:id,version,text:'周二\n手写段落续写'})
  assert.equal(response.status,409)
  const {state}=await response.json()
  assert.equal(state.id,id)
  assert.notEqual(state.version,version)
  assert.equal(state.version,doc.state().version)
  assert.equal(state.text,external)
  assert.equal(state.suggestions[0].id,suggestions[0].id)
  assert(state.suggestions[0].conflict)
  assert.equal(readFileSync(doc.path,'utf8'),external)
})
test('unconfirmed sidebar launch offers fallback without opening another session',async t=>{
  const {app,events}=await setup(t)
  const info=await app.command({action:'new'})
  await delay(110)
  assert.equal(events[0].browserUrl,info.browserUrl)
  const next=await app.command({action:'open',path:info.drafts[0].path})
  assert.equal(next.url,info.url)
})
test('the workbench loads its local font only from the document asset list',async t=>{
  const {app}=await setup(t,true)
  const {browserUrl:url}=await app.command({action:'new'})
  const html=await fetch(url)
  assert.match(html.headers.get('content-security-policy'), /font-src 'self';/)
  assert.match(await html.text(),/fonts\/font.css/)
  const css=await fetch(url+'fonts/font.css')
  assert.match(css.headers.get('content-type'),/^text\/css/)
  assert.match(await css.text(),/font-display:\s*swap/)
  const font=await fetch(url+'fonts/public-sans.woff2')
  assert.equal(font.headers.get('content-type'),'font/woff2')
  assert.equal(Buffer.from(await font.arrayBuffer()).toString('ascii',0,4),'wOF2')
  assert.equal((await fetch(url+'fonts/private.txt')).status,404)
  assert.equal((await fetch(app.origin+'/fonts/public-sans.woff2')).status,404)
})
test('foreign requests cannot save, enumerate local files, or attach arbitrary chats',async t=>{
  const {app}=await setup(t,true)
  const info=await app.command({action:'new'})
  const url=info.browserUrl
  assert.equal((await fetch(app.origin+'/state')).status,404)
  assert.equal((await fetch(url+'current.md')).status,403)
  assert.equal((await post(url+'save',{text:'bad'},'http://example.com')).status,403)
  assert.equal((await fetch(url+'save',{method:'POST',body:'{}'})).status,403)
  assert.equal((await post(url+'session',{action:'restore',threadId:randomUUID()})).status,403)
  assert.equal((await post(url+'new',{})).status,404)
  assert.equal((await fetch(url)).headers.get('referrer-policy'),'no-referrer')
  assert.equal(readFileSync(info.drafts[0].path,'utf8'),'')
})
test('return a late reply to A while B is in front, then restore A after restart',async t=>{
  const {app,returns,bridge}=await setup(t)
  const a=await app.command({action:'new'})
  const av=app.views.get(a.docId)
  const st=app.state(av)
  await app.request(av,'save',{documentId:st.id,text:'第一段',version:st.version})
  const key=revision(st.id,'第一段')
  const b=await app.command({action:'new'})
  const bv=app.views.get(b.docId)
  returns.set(thread(a),[{id:'x',text:'```diff\n@@ '+key+' @@\n-第一段\n+已修改\n```'}])
  app.poll()
  await delay(10)
  assert.equal(app.current,bv)
  assert.equal(app.state(av).suggestions.length,1)
  assert.equal(app.state(bv).suggestions.length,0)
  assert.equal(app.state(av).text,'第一段')
  const restart=new Workbench({home:app.library.home,bridge})
  restart.origin=app.origin
  try {
    const again=await restart.command({action:'open',docId:a.docId})
    assert.equal(thread(again),thread(a))
    assert.equal(restart.state(restart.current).suggestions.length,1)
    const saved=restart.state(restart.current)
    await restart.request(restart.current,'decide',{documentId:saved.id,decision:'reject',ids:saved.suggestions.map(s=>s.id),version:saved.version})
    assert.equal(restart.state(restart.current).text,'第一段')
  } finally { await restart.close() }
})
test('offline editing works, reconnect creates a session and failed restore keeps association',async t=>{
  const {app,bridge}=await setup(t)
  const create=bridge.create
  bridge.create=async()=>{ throw Error('Codex 未连接。') }
  const info=await app.command({action:'new'})
  assert.equal(info.url,info.browserUrl)
  const v=app.current
  const offline=app.state(v)
  assert.equal(offline.session.status,'offline')
  await app.request(v,'save',{documentId:offline.id,text:'离线手写内容',version:offline.version})
  bridge.create=create
  const first=await app.request(v,'reconnect',{})
  assert.equal(first.session.status,'connected')
  assert.equal(first.session.message,'')
  const old=v.doc.data.current
  const second=await app.request(v,'session',{action:'new'})
  assert.equal(second.session.history[0].id,old)
  assert.match(second.session.history[0].title,/^会话 · /)
  bridge.verify=async()=>{throw Error('只读权限无法确认。')}
  await assert.rejects(app.request(v,'session',{action:'restore',threadId:old}),/只读权限无法确认/)
  for (const [code,reason] of [['DELETED',/所选会话已被删除/],['BUSY',/请稍后重试/]]) {
    bridge.verify=async()=>{throw Object.assign(Error(),{code})}
    await assert.rejects(app.request(v,'session',{action:'restore',threadId:old}),reason)
    assert.equal(app.state(v).session.currentId,second.session.currentId)
  }
  assert.equal(app.state(v).session.url,second.session.url)
  bridge.verify=async()=>true
  const last=await app.request(v,'session',{action:'restore',threadId:old})
  assert.equal(last.session.url,first.session.url)
  assert.equal(last.text,'离线手写内容')
})
test('a deleted thread is not silently replaced',async t=>{
  const {app,bridge}=await setup(t)
  await app.command({action:'new'})
  const v=app.current
  const id=v.doc.data.current
  const forgotten=[]
  bridge.forget=threadId=>forgotten.push(threadId)
  bridge.read=async()=>{throw Object.assign(Error(),{code:'DELETED'})}
  app.poll()
  await delay(15)
  assert.equal(app.state(v).session.status,'deleted')
  assert.equal(app.state(v).session.message,'原会话已删除，你可以新建会话。')
  assert.equal(v.doc.data.current,id)
  assert.equal(v.doc.data.sessions.length,1)
  assert.deepEqual(forgotten,[id])
})
