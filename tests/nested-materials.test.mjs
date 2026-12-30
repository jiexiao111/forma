import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {agentMaterial,listMaterials,previewImage,previewLink,previewMaterial} from '../service/materials.mjs'

const png=Buffer.from('89504e470d0a1a0a','hex')

async function setup(t,text) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-nested-materials-')))
  const folder=join(root,'任务'),nested=join(folder,'章节','配图')
  const app=new Workbench({home:join(root,'profile'),bridge:{async close(){}}})
  t.after(async()=>{
    await app.close()
    fs.rmSync(root,{recursive:true,force:true})
  })
  for (const dir of [nested,join(folder,'assets'),join(folder,'A.assets')]) fs.mkdirSync(dir,{recursive:true})
  fs.writeFileSync(join(folder,'assets','记录 1.md'),'[返回](../A.md)')
  fs.writeFileSync(join(folder,'assets','封面.png'),png)
  fs.writeFileSync(join(folder,'A.md'),'[记录](assets/记录%201.md)')
  fs.writeFileSync(join(nested,'A.md'),text)
  const view=app.view(app.library.open({path:join(folder,'A.md')}))
  view.workspace.bind(folder)
  const select=directoryKey=>app.request(view,'select',{documentId:view.doc.id,name:'A.md',directoryKey})
  const list=()=>listMaterials(view.doc,view.workspace)
  const before=app.state(view)
  let key='root'
  for (const name of ['章节','配图']) {
    const {directories}=await app.request(view,'documents',{directoryKey:key})
    assert.deepEqual(directories.map(d=>d.name),[name])
    key=directories[0].key
  }
  const state=await select(key)
  assert.equal(state.materialScope,before.materialScope)
  assert.notEqual(state.id,before.id)
  const link=(at,source)=>previewLink(view,{documentId:state.id,version:state.version,at,source})
  return {view,root,folder,nested,select,list,state,link}
}

test('nested documents share the root library and count saved references by file, including namesakes',async t=>{
  const text='[记录](../../assets/记录%201.md#附录) [重复][记录]\n\n[记录]: <../../assets/记录 1.md>\n\n'+
    '[同名](assets/补充.txt) [旧资料](../../A.assets/笔记 1.txt)'
  const {view,folder,nested,select,list,link}=await setup(t,text)
  fs.writeFileSync(join(nested,'未打开.md'),'[记录](../../assets/记录%201.md)')
  fs.writeFileSync(join(folder,'A.assets','笔记 1.txt'),'旧资料')
  agentMaterial(view,{name:'补充.txt',create:true,text:'任务素材'})
  assert.equal(fs.readFileSync(join(folder,'assets','补充.txt'),'utf8'),'任务素材')
  assert(!fs.existsSync(join(nested,'assets')))
  const {items,incomplete}=await list()
  assert.equal(incomplete,false)
  const note=items.find(i=>i.relativePath==='assets/记录 1.md')
  assert.equal(note.referenceCount,2)
  assert.equal(items.find(i=>i.name==='补充.txt').used,false)
  assert.equal(items.find(i=>i.name==='笔记 1.txt').referenceCount,1)
  assert.equal(link(text.indexOf('[旧资料]')).text,'旧资料')
  const preview=link(0)
  assert.equal(preview.text,'[返回](../A.md)')
  assert.equal(link(0,preview.id).text,'[记录](assets/记录%201.md)')
  await select('root')
  assert.deepEqual((await list()).items,items)
  assert.equal(previewMaterial(view.doc,note.id,view.workspace).data.toString(),preview.text)
  fs.writeFileSync(join(nested,'A.md'),'引用已删除')
  assert.equal((await list()).items.find(i=>i.id===note.id).referenceCount,1)
})

test('nested previews resolve beside the document and up to the task root, rejecting escapes and links',async t=>{
  const text='![图](../../assets/封面.png) ![旁图](./插图.png) ![越界](../../../外部.png) ![隐藏](%2e%2e/图.png)\n'+
    '[本地](说明.txt) [越界](../../../外部.txt) [链接](别名/外部.txt)'
  const {view,root,nested,select,state,link}=await setup(t,text)
  fs.writeFileSync(join(root,'外部.txt'),'外部')
  fs.writeFileSync(join(root,'外部.png'),png)
  fs.writeFileSync(join(nested,'插图.png'),png)
  fs.writeFileSync(join(nested,'说明.txt'),'本地')
  fs.symlinkSync(root,join(nested,'别名'))
  const images=new Map(state.images)
  const cover=images.get('../../assets/封面.png')
  assert.deepEqual(previewImage(view,cover).data,png)
  assert.deepEqual(previewImage(view,images.get('./插图.png')).data,png)
  assert.equal(images.get('../../../外部.png'),null)
  assert.equal(images.get('%2e%2e/图.png'),null)
  assert.equal(link(text.indexOf('[本地]')).text,'本地')
  assert.throws(()=>link(text.lastIndexOf('[越界]')),{status:403})
  assert.throws(()=>link(text.indexOf('[链接]')),{status:404})
  await select('root')
  assert.throws(()=>previewImage(view,cover),{status:404})
})

test('a previously opened directory replaced by a symlink cannot contribute external references',async t=>{
  const {root,nested,select,list}=await setup(t,'正文')
  await select('root')
  fs.renameSync(nested,join(root,'原目录'))
  fs.writeFileSync(join(root,'A.md'),'![伪引用](../../assets/封面.png)')
  fs.symlinkSync(root,nested)
  const {items,incomplete}=await list()
  assert.equal(incomplete,true)
  assert.equal(items.find(i=>i.name==='封面.png').used,false)
})
