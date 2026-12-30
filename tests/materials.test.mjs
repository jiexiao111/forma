import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { request } from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { Workbench } from '../service/workbench.mjs'
import { serve } from '../service/http.mjs'
import { addMaterial, materialDirectory } from '../service/materials.mjs'

async function setup(t,text='') {
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-media-')))
  let server
  const app=new Workbench({home,bridge:{async close(){}}})
  t.after(async()=>{
    server?.close()
    server?.closeAllConnections()
    await app.close()
    fs.rmSync(home,{recursive:true,force:true})
  })
  const files=['手册.md','另一篇.markdown'].map(name=>{
    const path=join(home,name)
    fs.writeFileSync(path,text)
    return app.library.open({path})
  })
  const [a,b]=files
  server=await serve(app)
  const view=app.view(a), base=view.url
  const url=(route,extra={},doc=a)=>base+route+'?'+new URLSearchParams({documentId:doc.id,...extra})
  const upload=(name,body,Origin=app.origin)=>fetch(url('material',{name}),{
    method:'POST',headers:{Origin,'Content-Type':'application/octet-stream'},body
  })
  const list=async()=>{
    const response=await fetch(url('materials'))
    assert.equal(response.status,200)
    const data=await response.json()
    assert(!JSON.stringify(data).includes(home))
    return data.items
  }
  const preview=id=>fetch(url('material',{id}))
  return {home,a,b,view,base,server,url,upload,list,preview,folder:join(home,'手册.assets')}
}

test('materials use the current file and only real links in the saved Markdown',async t=>{
  const text='[资料](./手册.assets/参考%20资料.txt#范围)\n![图][cover]\n\n[cover]: <手册.assets/封面.png>\n\n`[示例](手册.assets/闲置.md)`'
  const {a,folder,upload,list,preview}=await setup(t,text)
  assert.deepEqual(await list(),[])
  assert(!fs.existsSync(folder))
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  for (const [name,body] of [['参考 资料.txt','一段文字'],['闲置.md','文字'],['封面.png',png],['产品.pdf','data']]) {
    const res=await upload(name,body)
    assert.equal(res.status,200)
    assert.deepEqual(await res.json(),{name})
  }
  const items=await list()
  const find=name=>items.find(i=>i.name===name)
  assert.equal(items.length,4)
  assert.equal(find('参考 资料.txt').used,true)
  assert.equal(find('参考 资料.txt').kind,'text')
  assert.equal(find('参考 资料.txt').size,Buffer.byteLength('一段文字'))
  assert.equal(find('封面.png').used,true)
  assert.equal(find('封面.png').kind,'image')
  assert.equal(find('闲置.md').used,false)
  assert.equal(find('产品.pdf').kind,'file')
  const pic=await preview(find('封面.png').id)
  assert.equal(pic.headers.get('content-type'),'image/png')
  assert.deepEqual(Buffer.from(await pic.arrayBuffer()),png)
  const note=await preview(find('参考 资料.txt').id)
  assert.equal(note.headers.get('content-type'),'text/plain; charset=utf-8')
  assert.equal(await note.text(),'一段文字')
  assert.equal((await preview(find('产品.pdf').id)).status,404)
  assert.equal(fs.readFileSync(a.path,'utf8'),text)
  a.save({version:a.state().version,text:'[示例](手册.assets/闲置.md)'})
  assert.deepEqual((await list()).filter(item=>item.used).map(item=>item.name),['闲置.md'])
})

test('materials reject paths, hidden files, duplicates, cross-origin posts and indirect links',async t=>{
  const {a,home,folder,base,upload,url,list,preview}=await setup(t)
  assert.equal((await fetch(base+'materials')).status,409)
  assert.equal((await upload('x.txt','abc','http://example.org')).status,403)
  for (const name of ['','../x','..','/tmp/x','a/b','a\\x','.hidden','bad\0name','a:b']) {
    assert.equal((await upload(name,'abc')).status,400)
  }
  assert(!fs.existsSync(folder))
  assert.equal(materialDirectory(a,true),folder)
  fs.writeFileSync(join(folder,'a.txt'),'first')
  fs.writeFileSync(join(folder,'.hidden'),'private')
  fs.symlinkSync(a.path,join(folder,'indirect.txt'))
  fs.linkSync(a.path,join(folder,'linked.txt'))
  assert.deepEqual((await list()).map(f=>f.name),['a.txt'])
  const duplicate=await upload('a.txt','second')
  assert.equal(duplicate.status,409)
  assert.deepEqual(Object.keys(await duplicate.json()),['error'])
  assert.equal(fs.readFileSync(join(folder,'a.txt'),'utf8'),'first')
  assert.equal((await preview('../手册.md')).status,404)
  const [{id}]=await list()
  fs.unlinkSync(join(folder,'a.txt'))
  fs.symlinkSync(a.path,join(folder,'a.txt'))
  assert.equal((await preview(id)).status,404)
  fs.renameSync(folder,join(home,'旧目录'))
  fs.symlinkSync(home,folder)
  assert.equal((await fetch(url('materials'))).status,403)
  assert.equal((await upload('new.txt','abc')).status,403)
  assert(!fs.existsSync(join(home,'new.txt')))
})

test('unsupported, mislabelled and oversized materials never serve active content',async t=>{
  const {a,folder,upload,list,preview}=await setup(t)
  await upload('file.html','<script>alert(1)</script>')
  await upload('vector.svg','<svg/>')
  await upload('fake.png','<svg/>')
  await upload('bad.txt',Buffer.from([255,0]))
  fs.writeFileSync(join(folder,'too-big.txt'),Buffer.alloc(512*1024+1))
  for (const item of await list()) {
    const res=await preview(item.id)
    const mislabelled=['fake.png','bad.txt'].includes(item.name)
    assert.equal(res.status,mislabelled?415:404)
    assert.equal(res.headers.get('x-content-type-options'),'nosniff')
  }
  const body=Readable.from([Buffer.alloc(1)])
  body.headers={'content-length':String(32*1024*1024+1)}
  await assert.rejects(addMaterial(a,'overflow',body,()=>{}),{status:413})
  assert(!fs.existsSync(join(folder,'overflow')))
})

test('switching the active document during upload cancels it and isolates prior previews',async t=>{
  const {a,b,server,view,url,upload,list,folder}=await setup(t)
  await upload('a.txt','only A')
  const [{id}]=await list()
  const target=url('material',{name:'in-flight.txt'})
  const first=once(server,'request')
  const req=request(target,{method:'POST',headers:{origin:new URL(target).origin,'content-type':'application/octet-stream'}})
  const received=once(req,'response')
  req.write('abc')
  await first
  view.workspace.doc=b
  req.end('def')
  const [result]=await received
  assert.equal(result.statusCode,409)
  result.resume()
  assert(!fs.existsSync(join(folder,'in-flight.txt')))
  assert(!fs.existsSync(materialDirectory(b)))
  assert.equal((await fetch(url('materials',{},a))).status,409)
  assert.equal((await fetch(url('material',{id},b))).status,404)
})
