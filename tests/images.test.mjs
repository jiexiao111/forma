import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {request} from 'node:http'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {Workbench} from '../service/workbench.mjs'
import {serve} from '../service/http.mjs'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')

async function setup(t,text,bound=true) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-images-')))
  const dir=join(root,'任务'), path=join(dir,'正文.md')
  for (const sub of ['docs/architecture','assets','正文.assets']) fs.mkdirSync(join(dir,sub),{recursive:true})
  fs.writeFileSync(path,text)
  const app=new Workbench({home:join(root,'profile'),bridge:{async close(){}}})
  let server
  t.after(async()=>{
    server?.close()
    server?.closeAllConnections()
    await app.close()
    fs.rmSync(root,{recursive:true,force:true})
  })
  server=await serve(app)
  const view=app.view(app.library.open({path}))
  if (bound) view.workspace.bind(dir)
  const state=()=>app.state(view)
  const images=()=>new Map(state().images)
  const get=(id,headers)=>fetch(view.url+'image?'+new URLSearchParams({id}),{headers})
  const link=(at,extra={})=>fetch(view.url+'previewlink',{method:'POST',
    headers:{Origin:app.origin,'Content-Type':'application/json'},
    body:JSON.stringify({at,documentId:view.doc.id,version:state().version,...extra})})
  return {app,root,dir,path,view,state,images,get,link,server}
}

test('the native viewer opens only a current image ID in an isolated preview page',async t=>{
  const {app,dir,view,state,images}=await setup(t,'![图](docs/示例.png)')
  fs.writeFileSync(join(dir,'docs/示例.png'),png)
  const events=[]
  const id=images().get('docs/示例.png')
  const open=(imageId,documentId=view.doc.id,origin=app.origin)=>fetch(view.url+'imagewindow',{
    method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({documentId,imageId,fromSidebar:false})})
  assert.equal(state().imageWindow,false)
  assert.equal((await open(id)).status,409)
  app.notify=event=>events.push(event)
  const before=state()
  assert.equal(before.imageWindow,true)
  assert.equal((await open(id,'other')).status,409)
  assert.equal((await open(id,view.doc.id,'https://example.org')).status,403)
  assert.equal((await open('docs/示例.png')).status,404)
  assert.equal((await open('https://example.org/image.png')).status,404)
  assert.equal(events.length,0)
  assert.equal((await open(id)).status,200)
  assert.deepEqual(events,[{event:'imageWindow',imageName:'示例.png',fromSidebar:true,url:view.url+'zoom.html?id='+id}])
  const page=await (await fetch(events[0].url)).text()
  assert.match(page,/src="\.\/zoom\.js"/)
  assert.doesNotMatch(page,/app\.js|editor\.js/)
  assert.equal((await fetch(view.url+'zoom.js')).status,200)
  assert.equal(state().version,before.version)
  assert.equal(state().id,before.id)
  await app.request(view,'save',{documentId:view.doc.id,version:before.version,text:'正文'})
  assert.equal((await open(id)).status,404)
  assert.equal(events.length,1)
})

test('Files opens the scoped image in the same zoom window without changing the active document',async t=>{
  const {app,dir,path}=await setup(t,'![图](docs/示例.png)')
  fs.writeFileSync(join(dir,'docs/示例.png'),png)
  const events=[]
  app.notify=e=>events.push(e)
  const {url,docId:documentId}=await app.command({action:'manageFile',file:{operation:'open',folder:false,path}})
  const state=async()=>(await fetch(url+'state')).json()
  const before=await state()
  assert(before.local && before.imageWindow)
  const id=new Map(before.images).get('docs/示例.png')
  const open=imageId=>fetch(url+'imagewindow',{method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json'},
    body:JSON.stringify({documentId,imageId,fromSidebar:true})})
  assert.equal((await open('docs/示例.png')).status,404)
  assert.equal((await open(id)).status,200)
  assert.deepEqual(events,[{event:'imageWindow',imageName:'示例.png',fromSidebar:false,url:url+'zoom.html?id='+id}])
  assert.equal((await state()).version,before.version)
  assert.equal(app.fileSelection.doc.id,documentId)
})

test('consecutive sidebar images, Files and non-image previews never share a focus request',async t=>{
  const text='![甲](a.png) ![乙](b.png) [说明](note.txt)'
  const {app,root,path,view,dir,images,link,state}=await setup(t,text)
  // Build before requesting the short-lived reader ticket. Never switch
  // applications during an unattended regression run.
  const native=process.argv.includes('--native-focus')
  const run=promisify(execFile),exe=join(root,'PreviewFocus')
  if (native) {
    const cwd=fileURLToPath(new URL('..',import.meta.url))
    await run('/usr/bin/xcrun',['--sdk','macosx','swiftc','-swift-version','5',
      'mac/Service.swift','mac/CodexMove.swift','mac/PreviewWindow.swift','tests/PreviewFocus.swift','-o',exe],{cwd})
  }
  for (const name of ['a.png','b.png']) fs.writeFileSync(join(dir,name),png)
  fs.writeFileSync(join(dir,'note.txt'),'预览测试')
  const events=[]
  app.notify=event=>events.push(event)
  const before=state()
  const files=await app.command({action:'manageFile',file:{operation:'open',folder:false,path}})
  const local=await (await fetch(files.url+'state')).json()
  async function show(url,documentId,imageId,fromSidebar) {
    const result=await fetch(url+'imagewindow',{method:'POST',
      headers:{Origin:app.origin,'Content-Type':'application/json'},
      body:JSON.stringify({documentId,imageId,fromSidebar})})
    assert.equal(result.status,200)
  }
  await show(view.url,before.id,images().get('a.png'),false)
  await show(view.url,before.id,images().get('b.png'),false)
  await show(files.url,local.id,new Map(local.images).get('a.png'),true)
  assert.deepEqual(await (await link(text.indexOf('[说明]'),{window:true,fromSidebar:true})).json(),{opened:true})
  assert.deepEqual(events.map(e=>[e.event,e.fromSidebar]),[
    ['imageWindow',true],['imageWindow',true],['imageWindow',false],['fileWindow',undefined],
  ])
  assert.notEqual(events[0].url,events[1].url)
  if (native) {
    const input=join(root,'events.json')
    fs.writeFileSync(input,JSON.stringify(events))
    const {stdout}=await run(exe,[input],{timeout:45000})
    console.log(stdout.trim())
  }
  assert.equal(state().version,before.version)
  assert.equal(fs.readFileSync(path,'utf8'),text)
})

test('Markdown stays inline in the sidebar while native previews require one-use, document-scoped access',async t=>{
  const text='[说明](docs/说明.md) [图](docs/图.png) [网页](docs/图.html) [越界](../private.md) [文本](docs/内容.txt)'
  const {app,view,dir,link,state,get}=await setup(t,text)
  const events=[]
  app.notify=e=>events.push(e)
  fs.writeFileSync(join(dir,'docs/说明.md'),'[内容](内容.txt)')
  fs.writeFileSync(join(dir,'docs/内容.txt'),'子目录')
  fs.writeFileSync(join(dir,'docs/图.png'),png)
  fs.writeFileSync(join(dir,'docs/图.html'),'<button>切换主题</button>')
  const before=state()
  const open=async label=>{
    const result=await link(text.indexOf('['+label+']'),{window:true})
    assert.deepEqual(await result.json(),{opened:true})
    return events.at(-1)
  }
  const read=(url,origin=app.origin)=>fetch(view.url+'readpreview',{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({ticket:new URL(url).searchParams.get('id')})})
  assert.equal((await link(text.indexOf('[越界]'),{window:true})).status,403)
  assert.equal(events.length,0)
  const file=await (await link(0,{window:true})).json()
  assert.equal(file.kind,'markdown')
  assert.equal((await (await link(0,{source:file.id,window:true})).json()).text,'子目录')
  assert.deepEqual(events,[])
  const txt=await open('文本')
  assert.equal(txt.event,'fileWindow')
  assert.equal(txt.fileName,'内容.txt')
  assert.match(txt.url.slice(view.url.length),/^reader\.html\?id=[\w-]{32}$/)
  assert.doesNotMatch(await (await fetch(txt.url)).text(),/app\.js|工作台/)
  assert.equal((await read(txt.url,'https://example.org')).status,403)
  const extra=await (await read(txt.url)).json()
  assert.equal(extra.documentId,before.id)
  assert.equal(extra.version,before.version)
  assert.equal((await read(txt.url)).status,404)
  const image=await open('图')
  assert.equal(image.event,'imageWindow')
  assert.equal(image.fromSidebar,true)
  assert.equal((await get(new URL(image.url).searchParams.get('id'))).status,200)
  const page=await open('网页')
  const frame=await (await read(page.url)).json()
  assert.equal(frame.kind,'html')
  const url=new URL(frame.url,page.url)
  assert.equal((await fetch(url)).status,403)
  const response=await fetch(url,{headers:{'Sec-Fetch-Dest':'iframe'}})
  assert.match(response.headers.get('content-security-policy'),/sandbox allow-scripts/)
  assert.equal(await response.text(),'<button>切换主题</button>')
  assert.equal(state().id,before.id)
  assert.equal(state().version,before.version)
  const stale=await open('文本')
  await app.request(view,'save',{documentId:before.id,version:before.version,text:'已更新'})
  assert.equal((await read(stale.url)).status,404)
})

test('reading links show Markdown and isolated single-use HTML without switching the working document',async t=>{
  const text=fs.readFileSync(new URL('../ARCHITECTURE.md',import.meta.url),'utf8')
  const {dir,path,view,link,state}=await setup(t,text)
  for (const name of ['PRODUCT.md','docs/architecture/forma-architecture.html']) {
    fs.copyFileSync(new URL('../'+name,import.meta.url),join(dir,name))
  }
  const original=state()
  const product=await (await link(text.indexOf('[查看产品设计]'))).json()
  assert.equal(product.kind,'markdown')
  assert.equal(product.text,fs.readFileSync(join(dir,'PRODUCT.md'),'utf8'))
  const html=await (await link(text.indexOf('[打开交互式架构图]'))).json()
  assert.equal(html.kind,'html')
  assert.match(html.url,/^\/preview\/[\w-]{32}$/)
  assert(!html.url.includes(view.key))
  const url=new URL(html.url,view.url)
  assert.equal((await fetch(url)).status,403)
  const frame=()=>fetch(url,{headers:{'Sec-Fetch-Dest':'iframe'}})
  const res=await frame()
  assert.equal(res.status,200)
  assert.match(res.headers.get('content-security-policy'),/sandbox allow-scripts; default-src 'none'/)
  assert(!res.headers.get('content-security-policy').includes('allow-same-origin'))
  assert.match(await res.text(),/<title>Forma · 本地优先架构<\/title>/)
  assert.equal((await frame()).status,404)
  assert.equal(state().id,original.id)
  assert.equal(state().version,original.version)
  assert.equal(fs.readFileSync(path,'utf8'),text)
})

test('Files drops an unused parent HTML preview when the nested document loses task access',async t=>{
  const {app,dir,path,view}=await setup(t,'根目录正文')
  fs.writeFileSync(join(dir,'docs/正文.md'),'[附录](../assets/附录.html)')
  fs.writeFileSync(join(dir,'assets/附录.html'),'<p>任务资料</p>')
  const doc=view.workspace.select('正文.md',false,view.workspace.list().directories[0].key)
  const open=path=>app.command({action:'manageFile',file:{operation:'open',folder:false,path}})
  const {url,docId}=await open(doc.path)
  const {version}=await (await fetch(url+'state')).json()
  const frame=await (await fetch(url+'previewlink',{method:'POST',
    headers:{Origin:app.origin,'Content-Type':'application/json'},
    body:JSON.stringify({documentId:docId,version,at:0})})).json()
  assert.equal(frame.kind,'html')
  await open(path)
  const response=await fetch(new URL(frame.url,url),{headers:{'Sec-Fetch-Dest':'iframe'}})
  assert.equal(response.status,404)
})

test('unused HTML and image previews recheck the saved file before the next poll',async t=>{
  const {dir,path,view,link,images,get}=await setup(t,'[附录](附录.html) ![图](a.png)')
  fs.writeFileSync(join(dir,'附录.html'),'<p>临时资料</p>')
  fs.writeFileSync(join(dir,'a.png'),png)
  const image=images().get('a.png')
  const frame=await (await link(0)).json()
  fs.writeFileSync(path,'正文已删除链接')
  assert.equal((await get(image)).status,404)
  assert.equal((await fetch(new URL(frame.url,view.url),{headers:{'Sec-Fetch-Dest':'iframe'}})).status,404)
})

test('a pending single-file preview cannot borrow a later folder binding',async t=>{
  const {dir,view,state,link,app,server}=await setup(t,'[旁稿](docs/旁稿.md)',false)
  fs.writeFileSync(join(dir,'docs/旁稿.md'),'旁稿')
  assert.equal((await link(0)).status,403)
  const {id:documentId,version}=state()
  const started=once(server,'request')
  const req=request(view.url+'previewlink',{method:'POST',headers:{Origin:app.origin,'Content-Type':'application/json'}})
  const received=once(req,'response')
  req.write('{')
  await started
  view.workspace.bind(dir)
  req.end(JSON.stringify({documentId,version,at:0}).slice(1))
  const [res]=await received
  res.resume()
  assert.equal(res.statusCode,404)
  assert.equal((await (await link(0)).json()).text,'旁稿')
})

test('a replacement task directory cannot inherit unused preview credentials',async t=>{
  const text='[附录](附录.html) ![图](a.png)'
  const {app,dir,path,view,link,images,get}=await setup(t,text)
  fs.writeFileSync(join(dir,'附录.html'),'<p>临时资料</p>')
  const events=[]
  app.notify=e=>events.push(e)
  const image=images().get('a.png')
  const frame=await (await link(0)).json()
  assert.deepEqual(await (await link(0,{window:true})).json(),{opened:true})
  const ticket=new URL(events.at(-1).url).searchParams.get('id')
  fs.renameSync(dir,dir+'-old')
  fs.mkdirSync(dir)
  fs.writeFileSync(path,text)
  fs.writeFileSync(join(dir,'a.png'),png)
  const read=await fetch(view.url+'readpreview',{method:'POST',
    headers:{Origin:app.origin,'Content-Type':'application/json'},body:JSON.stringify({ticket})})
  assert.equal(read.status,404)
  assert.equal((await fetch(new URL(frame.url,view.url),{headers:{'Sec-Fetch-Dest':'iframe'}})).status,404)
  assert.equal((await get(image)).status,404)
  assert.equal((await get(images().get('a.png'))).status,200)
})

test('relative images and further links use the directory of the previewed Markdown',async t=>{
  const text='[查看](<docs/目录 图.md>)\n\n![自己](图片.png)'
  const {dir,link,images,get}=await setup(t,text)
  const child='![图](图片.png) [正文][ref]\n\n[ref]: 文件%20A.txt'
  fs.writeFileSync(join(dir,'docs/目录 图.md'),child)
  fs.writeFileSync(join(dir,'docs/图片.png'),png)
  fs.writeFileSync(join(dir,'docs/文件 A.txt'),'附件正文')
  const main=images().get('图片.png')
  const preview=await (await link(0)).json()
  const nested=new Map(preview.images).get('图片.png')
  assert.notEqual(nested,main)
  assert.equal((await get(main)).status,404)
  assert.deepEqual(Buffer.from(await (await get(nested)).arrayBuffer()),png)
  const note=await (await link(child.indexOf('[正文]'),{source:preview.id})).json()
  assert.deepEqual(note,{name:'文件 A.txt',kind:'text',text:'附件正文'})
  assert.equal((await link(0,{source:'expired'})).status,409)
})

test('returning to an earlier preview preserves its links and images only for the saved revision',async t=>{
  const {app,view,dir,link,get,state}=await setup(t,'[目录](docs/目录.md)')
  const child='[下一级](子页.md) [说明](说明.txt) ![图](图.png)'
  const path=join(dir,'docs/目录.md')
  fs.writeFileSync(path,child)
  fs.writeFileSync(join(dir,'docs/子页.md'),'[图片](图.png)')
  fs.writeFileSync(join(dir,'docs/图.png'),png)
  fs.writeFileSync(join(dir,'docs/说明.txt'),'返回后打开')
  const first=await (await link(0)).json()
  const image=new Map(first.images).get('图.png')
  const second=await (await link(0,{source:first.id})).json()
  assert.equal((await (await link(0,{source:second.id})).json()).kind,'image')
  assert.equal((await get(image)).status,200)
  const note=()=>link(child.indexOf('[说明]'),{source:first.id})
  assert.equal((await (await note()).json()).text,'返回后打开')
  fs.writeFileSync(path,child.replace('说明.txt','子页.md'))
  assert.equal((await note()).status,409)
  fs.writeFileSync(path,child)
  const before=state()
  await app.request(view,'save',{documentId:before.id,version:before.version,text:'移除链接'})
  assert.equal((await note()).status,409)
  assert.equal((await get(image)).status,404)
})

test('links must come from the current saved document and remain inside its allowed folder',async t=>{
  const text=['[图](assets/a.png)','[越界](%2E%2E/x.md)','[外部](https://example.org/x.md)',
    '[缺失](missing.txt)','[符号链接](docs/link.md)','[文件](docs/文件 A.txt)','[未知](a.zip)',
    '`[代码](docs/文件%20A.txt)`'].join('\n')
  const {root,dir,link,get,view}=await setup(t,text)
  fs.writeFileSync(join(dir,'assets/a.png'),png)
  fs.writeFileSync(join(dir,'docs/文件 A.txt'),'本地内容')
  fs.writeFileSync(join(root,'x.md'),'outside')
  fs.symlinkSync(join(root,'x.md'),join(dir,'docs/link.md'))
  const item=await (await link(0)).json()
  assert.equal(item.kind,'image')
  assert.equal((await get(item.id)).status,200)
  for (const [label,status] of [['越界',403],['外部',403],['缺失',404],['符号链接',404],['文件',200],['未知',415],['代码',404]]) {
    assert.equal((await link(text.indexOf('['+label+']'))).status,status,label)
  }
  assert.equal((await link(0,{version:'expired'})).status,409)
  assert.equal((await link(0,{documentId:'other'})).status,409)
  assert.equal((await link(-1,{path:'docs/文件 A.txt'})).status,404)
  view.workspace.bound=false
  assert.equal((await link(text.indexOf('[文件]'))).status,403)
})

test('the architecture SVG is returned unchanged as an isolated image, never as an active page',async t=>{
  const text=fs.readFileSync(new URL('../ARCHITECTURE.md',import.meta.url),'utf8')
  const relative='docs/architecture/forma-architecture.svg'
  const svg=fs.readFileSync(new URL('../'+relative,import.meta.url))
  const {view,dir,path,get}=await setup(t,text)
  fs.writeFileSync(join(dir,relative),svg)
  const {images}=await fetch(view.url+'state').then(r=>r.json())
  assert.equal(images.length,1)
  const [[target,id]]=images
  assert.equal(target,relative)
  assert.match(id,/^[\w-]{43}$/)
  const response=await get(id)
  assert.equal(response.status,200)
  assert.equal(response.headers.get('content-type'),'image/svg+xml')
  assert.match(response.headers.get('content-security-policy'),/default-src 'none'.*sandbox/)
  assert.equal(response.headers.get('x-content-type-options'),'nosniff')
  assert.equal(response.headers.get('cache-control'),'no-store')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),svg)
  assert.equal((await get(id,{Origin:'https://example.org'})).status,403)
  assert.equal((await get(relative)).status,404)
  assert.equal(fs.readFileSync(path,'utf8'),text)
})

test('quoted, raw and percent-encoded local filenames use the active document directory',async t=>{
  const targets=['./assets/封面%20%28图%29%23%3F%25.png','assets/封面 (图)%23%3F%25.png',
    'assets/封面 \\(图\\)%23%3F%25.png','docs/图 1.png','图.png?v=1#top']
  const text=targets.map((name,i)=>'![图]('+(i===3 ? '<'+name+'> "说明"' : name)+')').join('\n')
  const {dir,images,get}=await setup(t,text)
  for (const name of ['assets/封面 (图)#?%.png','docs/图 1.png','图.png']) fs.writeFileSync(join(dir,name),png)
  const ids=images()
  assert.deepEqual([...ids.keys()],targets)
  for (const id of ids.values()) {
    const res=await get(id)
    assert.equal(res.headers.get('content-type'),'image/png')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),png)
  }
})

test('only approved image references grant access, and changing documents invalidates old IDs',async t=>{
  const text='[链接](other.png)\n\n`![代码](example.png)`\n\n待修改'
  const {view,state,images,dir,get}=await setup(t,text)
  fs.writeFileSync(join(dir,'cover.png'),png)
  view.doc.suggest(view.doc.synced,[{before:'待修改',after:'![封面](cover.png)'}])
  assert.equal(images().size,0)
  const pending=state()
  view.doc.decide({version:pending.version,ids:[pending.suggestions[0].id],decision:'accept'})
  const id=images().get('cover.png')
  assert.equal((await get(id)).status,200)
  fs.writeFileSync(join(dir,'其他.md'),'![同图](cover.png)')
  view.workspace.select('其他.md')
  assert.notEqual(images().get('cover.png'),id)
  assert.equal((await get(id)).status,404)
  view.workspace.select('正文.md')
  view.doc.save({version:state().version,text})
  assert.equal((await get(id)).status,404)
})

test('single-file access is confined to the document attachment folder until explicitly bound',async t=>{
  const {images,dir,get,view}=await setup(t,'![图](正文.assets/a.png) ![图](docs/a.png)',false)
  for (const folder of ['正文.assets','docs']) fs.writeFileSync(join(dir,folder,'a.png'),png)
  const ids=images()
  assert.equal((await get(ids.get('正文.assets/a.png'))).status,200)
  assert.equal(ids.get('docs/a.png'),null)
  view.workspace.bind(dir)
  assert.equal((await get(images().get('docs/a.png'))).status,200)
})

test('image previews reject external paths, disguised files, oversize files and indirect links',async t=>{
  const blocked=['../x.png','%2e%2e/x.png','/tmp/x.png','a%2F..%2Fx.png','docs/%2Ehidden.png',
    'https://example.org/x.png','file:///tmp/x.png','//example.org/x.png','docs/a.txt']
  const bad=['link.png','dir/x.png','hard.png','fake.png','fake.svg','large.png','missing.png']
  const {root,dir,images,get}=await setup(t,[...blocked,...bad].map(s=>'![图]('+s+')').join('\n'))
  fs.writeFileSync(join(root,'x.png'),png)
  fs.symlinkSync(join(root,'x.png'),join(dir,'link.png'))
  fs.symlinkSync(root,join(dir,'dir'))
  fs.writeFileSync(join(root,'y.png'),png)
  fs.linkSync(join(root,'y.png'),join(dir,'hard.png'))
  for (const name of ['fake.png','fake.svg']) fs.writeFileSync(join(dir,name),'<html><script></script></html>')
  fs.writeFileSync(join(dir,'large.png'),png)
  fs.truncateSync(join(dir,'large.png'),12*1024*1024+1)
  const ids=images()
  for (const name of blocked) assert.equal(ids.get(name),null,name)
  for (const name of bad) assert.equal((await get(ids.get(name))).status,404,name)
})
