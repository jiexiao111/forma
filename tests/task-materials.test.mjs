import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '../service/http.mjs'
import { Workbench } from '../service/workbench.mjs'
import { bind as bindFolder } from './folder-actions.mjs'

async function setup(t,{single=false}={}) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-task-materials-')))
  const folder=join(root,'稿件'), home=join(root,'profile'), threadId=randomUUID()
  mkdirSync(folder)
  for (const name of ['A.md','B.md']) writeFileSync(join(folder,name),'')
  const bridge={async rebind(request,commit){commit()},async checkOrdinary(id){ assert.equal(id,threadId) },async close(){}}
  const events=[]
  let app,server
  async function stop() {
    if (server) await new Promise(resolve=>{ server.close(resolve); server.closeAllConnections() })
    await app?.close()
  }
  t.after(async()=>{ await stop(); rmSync(root,{recursive:true,force:true}) })
  async function start() {
    app=new Workbench({home,bridge,notify:event=>events.push(event)})
    server=await serve(app)
    // The fixture restarts on the same port within a single event-loop
    // turn. Prevent fetch from reusing a socket from the stopped server.
    server.maxRequestsPerSocket=1
    if (single) await app.command({action:'browser',path:join(folder,'A.md')})
    else await app.fromThread({action:'open',threadId})
  }
  const bind=path=>bindFolder(app,path)
  const select=name=>app.request(app.current,'select',{documentId:app.current.doc.id,name})
  const state=()=>app.state(app.current)
  async function reveal() {
    await app.request(app.current,'reveal',{documentId:app.current.doc.id,scope:state().materialScope})
    const event=events.at(-1)
    assert.equal(event.event,'revealMaterials')
    return event.path
  }
  const url=(route,params={})=>app.current.url+route+'?'+new URLSearchParams({scope:state().materialScope,...params})
  const headers=()=>({origin:app.origin,'content-type':'application/octet-stream'})
  const upload=(name,body)=>fetch(url('material',{name}),{method:'POST',headers:headers(),body})
  const list=async()=>{
    const res=await fetch(url('materials'))
    assert.equal(res.status,200)
    const data=await res.json()
    assert(!JSON.stringify(data).includes(root))
    return data.items
  }
  const preview=async id=>{
    const res=await fetch(url('material',{id}))
    assert.equal(res.status,200)
    return res.text()
  }
  // Hold the body open until the server has validated the original scope.
  async function uploadAcross(name,change) {
    const started=once(server,'request')
    const req=request(url('material',{name}),{method:'POST',headers:headers()})
    const received=once(req,'response')
    req.write('first')
    await started
    await change()
    req.end('last')
    const [res]=await received
    res.resume()
    return res.statusCode
  }
  await start()
  if (!single) await bind(folder)
  return {root,folder,bind,select,state,url,upload,list,preview,reveal,uploadAcross,
    async restart(){ await stop(); await start() }}
}

test('one upload serves every document, counts distinct saved Markdown files and survives restart',async t=>{
  const {folder,select,state,upload,list,preview,reveal,restart}=await setup(t)
  const a=state()
  assert.equal(a.name,'A.md')
  assert.equal(typeof a.materialScope,'string')
  assert(a.materialScope && !a.materialScope.includes(folder))
  const name='采访 记录.txt'
  writeFileSync(join(folder,'A.md'),'[访谈](./assets/采访%20记录.txt)\n[重复](<assets/采访 记录.txt>)')
  writeFileSync(join(folder,'B.md'),'[资料][note]\n\n[note]: assets/采访%20记录.txt#摘要')
  writeFileSync(join(folder,'C.markdown'),'`[示例](assets/采访%20记录.txt)`')
  assert.equal((await upload(name,'采访内容')).status,200)
  const [item]=await list()
  assert.equal(item.relativePath,'assets/'+name)
  assert.equal(item.used,true)
  assert.equal(item.referenceCount,2)
  const b=await select('B.md')
  assert.equal(b.materialScope,a.materialScope)
  assert.equal(await reveal(),join(folder,'assets'))
  assert.equal(await preview(item.id),'采访内容')
  assert.deepEqual(await list(),[item])
  assert.equal((await upload(name,'重复')).status,409)
  assert.equal(readFileSync(join(folder,'assets',name),'utf8'),'采访内容')
  for (const dir of ['A.assets','B.assets']) assert(!existsSync(join(folder,dir)))
  writeFileSync(join(folder,'A.md'),'不再引用')
  assert.equal((await list())[0].referenceCount,1)
  await restart()
  assert.equal(state().name,'B.md')
  const [restored]=await list()
  assert.equal(await preview(restored.id),'采访内容')
  writeFileSync(join(folder,'B.md'),'不再引用')
  const [unused]=await list()
  assert.equal(unused.referenceCount,0)
  assert.equal(unused.used,false)
  writeFileSync(join(folder,'C.markdown'),'[访谈](assets/采访%20记录.txt)')
  assert.equal((await list())[0].referenceCount,1)
})

test('legacy folders stay intact, and a standalone file only gains shared access after binding',async t=>{
  const {folder,state,bind,list,preview}=await setup(t,{single:true})
  const original=state().materialScope
  const paths=['A.assets','B.assets','assets']
  for (const dir of paths) {
    mkdirSync(join(folder,dir))
    writeFileSync(join(folder,dir,'资料.txt'),dir)
  }
  const body='[第一份](A.assets/资料.txt)\n[第二份](B.assets/资料.txt)'
  writeFileSync(join(folder,'A.md'),body)
  const personal=await list()
  assert.deepEqual(personal.map(i=>i.relativePath),['A.assets/资料.txt'])
  await bind(folder)
  assert.notEqual(state().materialScope,original)
  const items=await list()
  assert.equal(items.length,3)
  assert.equal(new Set(items.map(i=>i.id)).size,3)
  for (const dir of paths) {
    const item=items.find(i=>i.relativePath===dir+'/资料.txt')
    assert.equal(item.name,'资料.txt')
    assert.equal(item.referenceCount,dir==='assets'?0:1)
    assert.equal(await preview(item.id),dir)
    assert.equal(readFileSync(join(folder,dir,'资料.txt'),'utf8'),dir)
  }
  assert.equal(readFileSync(join(folder,'A.md'),'utf8'),body)
  rmSync(join(folder,'B.md'))
  assert.equal((await list()).find(i=>i.relativePath==='B.assets/资料.txt').referenceCount,1)
})

test('a pending upload follows the folder, never a new task with the same folder name',async t=>{
  const {root,folder,select,state,bind,url,list,uploadAcross}=await setup(t)
  const other=join(root,'另一个任务','稿件')
  mkdirSync(other,{recursive:true})
  writeFileSync(join(other,'A.md'),'')
  const scope=state().materialScope
  assert.equal(await uploadAcross('完成.txt',()=>select('B.md')),200)
  assert.equal(readFileSync(join(folder,'assets','完成.txt'),'utf8'),'firstlast')
  const [item]=await list()
  const stalePreview=url('material',{id:item.id})
  assert.equal(await uploadAcross('取消.txt',()=>bind(other)),409)
  assert.notEqual(state().materialScope,scope)
  assert.equal((await fetch(stalePreview)).status,409)
  assert.deepEqual(await list(),[])
  assert.equal((await fetch(url('material',{id:item.id}))).status,404)
  for (const dir of [folder,other]) assert(!existsSync(join(dir,'assets','取消.txt')))
})

test('shared uploads cannot follow an assets directory link outside the task',async t=>{
  const {root,folder,url,upload}=await setup(t)
  const outside=join(root,'外部')
  mkdirSync(outside)
  writeFileSync(join(outside,'外部.txt'),'外部资料')
  symlinkSync(outside,join(folder,'assets'))
  assert.equal((await fetch(url('materials'))).status,403)
  assert.equal((await upload('新资料.txt','不可写入')).status,403)
  assert(!existsSync(join(outside,'新资料.txt')))
})
