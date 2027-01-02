import test from 'node:test'
import assert from './workbench-assert.mjs'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Library } from '../service/library.mjs'
import { Workspace } from '../service/workspace.mjs'
import { agentMaterial, listMaterials, previewMaterial } from '../service/materials.mjs'

function setup(t) {
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-agent-media-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const library=new Library(home)
  const owner=library.newDocument()
  const workspace=new Workspace(library,owner)
  const asset=(args)=>agentMaterial({doc:workspace.doc,workspace},args)
  return {asset,workspace,folder:join(workspace.folder,'assets'),owner}
}

test('agent text is shared across documents and changes only against the version read',async t=>{
  const {owner,workspace,asset,folder}=setup(t)
  const name='面试 速查.md',file=join(folder,name)
  const first=asset({name,create:true,text:'旧稿'})
  assert.equal(first.created,true)
  assert.deepEqual(asset({name}),{name,version:first.version,text:'旧稿'})
  assert.throws(()=>asset({name,create:true,text:'覆盖'}),{status:409})
  assert.throws(()=>asset({name,text:'覆盖'}),{status:400})
  assert.throws(()=>asset({name,create:true,version:first.version,text:'覆盖'}),{status:400})
  assert.equal(fs.readFileSync(file,'utf8'),'旧稿')
  const {items:[item]}=await listMaterials(owner,workspace)
  assert.equal(previewMaterial(owner,item.id,workspace).data.toString(),'旧稿')
  const second=workspace.select('第二篇',true)
  const next=asset({name,version:first.version,text:'新稿'})
  assert.equal(next.created,false)
  assert.notEqual(next.version,first.version)
  assert.equal(workspace.doc,second)
  assert.deepEqual(asset({name}),{name,version:next.version,text:'新稿'})
  assert.throws(()=>previewMaterial(second,item.id,workspace),{status:404})
  const {items:[current]}=await listMaterials(second,workspace)
  assert.equal(previewMaterial(second,current.id,workspace).data.toString(),'新稿')
  assert.throws(()=>asset({name,version:first.version,text:'旧版覆盖'}),{status:409})
  fs.writeFileSync(file,'手改')
  assert.throws(()=>asset({name,version:next.version,text:'覆盖'}),{status:409})
  assert.equal(fs.readFileSync(file,'utf8'),'手改')
  assert.deepEqual(fs.readdirSync(folder),[name])
  for (const doc of [owner,second]) assert.equal(fs.readFileSync(doc.path,'utf8'),'')
})

test('a Markdown asset separately opened as a document cannot bypass review',t=>{
  const {workspace,asset,folder}=setup(t)
  const name='资料.md',file=join(folder,name)
  const {version}=asset({name,create:true,text:'已确认的文稿'})
  workspace.library.open({path:file})
  assert.throws(()=>asset({name,version,text:'覆盖文稿'}),{status:409})
  assert.equal(fs.readFileSync(file,'utf8'),'已确认的文稿')
})

test('agent requests stay inside assets, reject links and never follow a replaced directory',t=>{
  const {owner,workspace,asset,folder}=setup(t)
  for (const name of ['../X.md','assets/nested.md','..\\X.md','/X.md','.private.md','z\u0000.md',
    '\ud800.md','a.md ','a:1.txt','a.json','file.exe','file.svg','手册.assets/a.md']) {
    assert.throws(()=>asset({name,create:true,text:'x'}),{status:400})
  }
  const name='资料.txt',file=join(folder,name)
  assert.throws(()=>asset({name}),{status:404})
  assert.throws(()=>agentMaterial({doc:owner},{name,create:true,text:'x'}),{status:403})
  assert(!fs.existsSync(folder))
  const {version}=asset({name,create:true,text:'x'})
  fs.unlinkSync(file)
  for (const link of [fs.symlinkSync,fs.linkSync]) {
    link(owner.path,file)
    assert.throws(()=>asset({name}),{status:403})
    assert.throws(()=>asset({name,version,text:'覆盖'}),{status:403})
    assert.throws(()=>asset({name,create:true,text:'覆盖'}),{status:409})
    fs.unlinkSync(file)
  }
  fs.rmdirSync(folder)
  fs.symlinkSync(workspace.folder,folder)
  assert.throws(()=>asset({name:owner.name}),{status:403})
  assert.throws(()=>asset({name,create:true,text:'新建'}),{status:403})
  assert.equal(fs.readFileSync(owner.path,'utf8'),'')
  assert(!fs.existsSync(join(workspace.folder,name)))
})

test('only well-formed previewable UTF-8 text is writable, preserving permissions',t=>{
  const {asset,folder}=setup(t)
  const name='Interview.MARKDOWN',file=join(folder,name)
  const full='中'.repeat(174762)+'ab'
  for (const text of [null,0,'a\0b','\ud800']) {
    assert.throws(()=>asset({name,create:true,text}),{status:400})
  }
  assert.throws(()=>asset({name,create:true,text:full+'x'}),{status:413})
  assert(!fs.existsSync(folder))
  const {version}=asset({name,create:true,text:full})
  assert.equal(asset({name}).text,full)
  assert.throws(()=>asset({name,version,text:full+'x'}),{status:413})
  assert.equal(fs.statSync(file).mode & 0o777,0o600)
  fs.chmodSync(file,0o640)
  asset({name,version:asset({name}).version,text:'有权限'})
  assert.equal(fs.statSync(file).mode & 0o777,0o640)
  fs.chmodSync(file,0o440)
  assert.throws(()=>asset({name,version:asset({name}).version,text:'不可写'}),{status:403})
  fs.chmodSync(file,0o600)
  fs.writeFileSync(file,Buffer.alloc(512*1024+1,65))
  assert.throws(()=>asset({name}),{status:413})
  for (const binary of [Buffer.from([0]),Buffer.from([0xff])]) {
    fs.writeFileSync(file,binary)
    assert.throws(()=>asset({name}),{status:415})
    assert.throws(()=>asset({name,version,text:'覆盖'}),{status:415})
    assert.deepEqual(fs.readFileSync(file),binary)
  }
})
