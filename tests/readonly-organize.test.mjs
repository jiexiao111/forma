import assert from './workbench-assert.mjs'
import * as fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {fixture} from './readonly-fixture.mjs'

test('a directory-only reply creates nested folders once, without opening a document',async t=>{
  const {view,folder,cli,scope,poll,reply,review}=await fixture(t)
  const current=view.doc, directories=['资料/访谈','资料/备忘']
  const {receipt}=cli(['prepare'],{scope,directories})
  assert.ok(!fs.existsSync(join(folder,'资料')))
  await poll(reply({receipt,directories}))
  for (const name of directories) assert.ok(fs.statSync(join(folder,name)).isDirectory())
  assert.equal(view.doc,current)
  assert.deepEqual((await review()).documents,[])
  fs.renameSync(join(folder,'资料'),join(folder,'归档'))
  await poll()
  assert.ok(!fs.existsSync(join(folder,'资料')))
})

test('a material-only reply creates the shared library and updates text without a review step',async t=>{
  const {view,folder,cli,scope,poll,reply,review}=await fixture(t)
  const files=['速记.txt','摘要.md'], assets=join(folder,'assets')
  const materials=files.map(name=>({name,create:true}))
  const first=cli(['prepare'],{scope,materials})
  assert.ok(!fs.existsSync(assets))
  await poll(reply({receipt:first.receipt,materials:materials.map(item=>({...item,text:'速记原文'}))}))
  const next=cli(['prepare'],{scope,materials:files.map(name=>({name}))})
  assert.deepEqual(next.materials.map(item=>item.text),['速记原文','速记原文'])
  const updates=files.map(name=>({name,text:'整理后\n'+name}))
  await poll(reply({receipt:next.receipt,materials:updates}))
  for (const {name,text} of updates) assert.equal(fs.readFileSync(join(assets,name),'utf8'),text)
  assert.deepEqual((await review()).documents,[])
  fs.writeFileSync(join(assets,files[0]),'用户补充')
  await poll()
  assert.equal(fs.readFileSync(join(assets,files[0]),'utf8'),'用户补充')
  assert.match(view.task.notice,/已保存 2 份素材/)
})

test('a mixed reply creates implicit parents and saves assets immediately, leaving only document text pending',async t=>{
  const {app,view,folder,cli,scope,poll,reply,review}=await fixture(t)
  const directories=['备份/一月']
  const doc={name:'访谈/初稿/稿件.md',create:true}, asset={name:'稿件.md',create:true}
  const {receipt}=cli(['prepare'],{scope,directories,documents:[doc],materials:[asset]})
  assert.ok(!fs.existsSync(join(folder,'访谈')))
  await poll(reply({receipt,directories,documents:[{...doc,text:'正文待审'}],materials:[{...asset,text:'参考资料'}]}))
  assert.match(app.state(view).notice,/已创建 4 个目录，已保存 1 份素材，1 篇文档已送审/)
  assert.ok(app.state(view).materialRevision)
  assert.ok(fs.statSync(join(folder,directories[0])).isDirectory())
  const checkDisk=()=>{
    assert.equal(fs.readFileSync(join(folder,doc.name),'utf8'),'')
    assert.equal(fs.readFileSync(join(folder,'assets',asset.name),'utf8'),'参考资料')
  }
  checkDisk()
  const {documents,scope:reviewScope}=await review()
  assert.deepEqual(documents.map(d=>[d.name,d.items.map(i=>i.after)]),[[doc.name,['正文待审']]])
  const [{id,name,version,items}]=documents
  await app.request(view,'taskdecide',{documentId:view.doc.id,scope:reviewScope,decision:'reject',
    selection:[{id,name,version,ids:items.map(item=>item.id)}]})
  assert.deepEqual((await review()).documents,[])
  checkDisk()
})

test('late material edits or name collisions stop a mixed reply before any writes',async t=>{
  const {view,folder,cli,scope,poll,reply,review}=await fixture(t)
  const assets=join(folder,'assets'), name='记录.txt', file=join(assets,name)
  const doc={name:'整理/初稿.md',create:true}, directories=['资料']
  fs.mkdirSync(assets)
  for (const item of [{name,create:true},{name}]) {
    const {receipt}=cli(['prepare'],{scope,directories,documents:[doc],materials:[item]})
    fs.writeFileSync(file,item.create ? '用户新建' : '用户更新')
    await poll(reply({receipt,directories,documents:[{...doc,text:'正文'}],materials:[{...item,text:'覆盖'}]}))
    assert.match(view.task.notice,/同名|变化|版本/)
    assert.equal(fs.readFileSync(file,'utf8'),item.create ? '用户新建' : '用户更新')
    for (const dir of ['整理','资料']) assert.ok(!fs.existsSync(join(folder,dir)))
    assert.deepEqual((await review()).documents,[])
  }
})

test('a late failure rolls back earlier material writes, placeholders and new directories together',async t=>{
  const {view,folder,cli,scope,poll,reply,review}=await fixture(t)
  const assets=join(folder,'assets'), doc={name:'报告/初稿.md',create:true}
  const materials=[{name:'新建.txt',create:true},{name:'原稿.md'},{name:'只读.txt'}]
  fs.mkdirSync(assets)
  fs.writeFileSync(join(assets,'原稿.md'),'原文')
  fs.writeFileSync(join(assets,'只读.txt'),'只读',{mode:0o444})
  const {receipt}=cli(['prepare'],{scope,documents:[doc],materials})
  await poll(reply({receipt,documents:[{...doc,text:'正文'}],materials:materials.map(item=>({...item,text:'修改'}))}))
  assert.match(view.task.notice,/只读/)
  assert.equal(fs.readFileSync(join(assets,'原稿.md'),'utf8'),'原文')
  assert.equal(fs.readFileSync(join(assets,'只读.txt'),'utf8'),'只读')
  assert.ok(!fs.existsSync(join(assets,'新建.txt')))
  assert.ok(!fs.existsSync(join(folder,'报告')))
  assert.deepEqual((await review()).documents,[])
})

test('preparation rejects illegal directories, unsafe material names, links and ambiguous operations',async t=>{
  const {root,folder,cli,scope}=await fixture(t)
  const assets=join(folder,'assets'), outside=join(root,'外部.md')
  fs.mkdirSync(assets)
  fs.writeFileSync(outside,'外部文档')
  fs.symlinkSync(root,join(folder,'外部'))
  fs.symlinkSync(outside,join(assets,'链接.md'))
  fs.linkSync(outside,join(assets,'硬链接.md'))
  const prepare=fields=>cli(['prepare'],{scope,...fields})
  for (const path of ['../越界','外部/越界','assets','旧.assets','子/.隐藏','子//目录','node_modules']) {
    assert.throws(()=>prepare({directories:[path]}))
  }
  const asset={name:'记录.txt',create:true}
  for (const materials of [[{name:'链接.md'}],[{name:'硬链接.md'}],[{name:'缺少.txt'}],
    [asset,{...asset,name:'记录.TXT'}],[{...asset,text:'提前写入'}],[{...asset,create:false}],
    ...['../外部.md','assets/记录.md','.隐藏.txt','参考.pdf','脚本.js'].map(name=>[{name,create:true}])]) {
    assert.throws(()=>prepare({materials}))
  }
  assert.equal(fs.readFileSync(outside,'utf8'),'外部文档')
  assert.ok(!fs.existsSync(join(assets,asset.name)))
  assert.ok(!fs.existsSync(join(root,'越界')))
})

test('collection rechecks the target directories and document status of a Markdown asset',async t=>{
  const {app,view,root,folder,cli,scope,poll,reply}=await fixture(t)
  const assets=join(folder,'assets'), file=join(assets,'资料.md')
  const directories=['新目录/子目录'], incoming={name:'新建.md',create:true}
  const dirs=cli(['prepare'],{scope,directories})
  const create=cli(['prepare'],{scope,materials:[incoming]})
  fs.symlinkSync(root,join(folder,'新目录'))
  fs.symlinkSync(root,assets)
  await poll(reply({receipt:dirs.receipt,directories}),reply({
    receipt:create.receipt,materials:[{...incoming,text:'越界'}]
  }))
  assert.ok(!fs.existsSync(join(root,'子目录')))
  assert.ok(!fs.existsSync(join(root,incoming.name)))
  fs.unlinkSync(assets)
  fs.mkdirSync(assets)
  fs.writeFileSync(file,'正文')
  const {receipt}=cli(['prepare'],{scope,materials:[{name:'资料.md'}]})
  app.library.open({path:file})
  await poll(reply({receipt,materials:[{name:'资料.md',text:'误覆盖'}]}))
  assert.match(view.task.notice,/文档/)
  assert.equal(fs.readFileSync(file,'utf8'),'正文')
})

test('replies cannot change the prepared targets, inject write fields or exceed text limits',async t=>{
  const {folder,cli,scope,poll,reply}=await fixture(t)
  const directories=['档案'], asset={name:'资料.txt',create:true}
  const {receipt}=cli(['prepare'],{scope,directories,materials:[asset]})
  const material={...asset,text:'原样'}
  for (const invalid of [{...material,name:'换名.txt'},{...material,name:'../越界.md'},
    {...material,version:'外部版本'},{...material,text:null},{...material,text:'\0'},{...material,text:'字'.repeat(175000)}]) {
    await poll(reply({receipt,directories,materials:[invalid]}))
  }
  await poll(reply({receipt,directories:['改名'],materials:[material]}))
  for (const path of ['档案','改名','assets','越界.md']) assert.ok(!fs.existsSync(join(folder,path)))
})
