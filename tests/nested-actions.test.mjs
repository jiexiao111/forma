import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'

async function setup(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'forma-nested-actions-')))
  const home=join(root,'profile'), events=[], threadId=randomUUID()
  const bridge={async checkOrdinary(){},async projects(){return []},async close(){}}
  let current
  t.after(async()=>{await current?.close();fs.rmSync(root,{recursive:true,force:true})})
  async function start() {
    await current?.close()
    const app=new Workbench({home,bridge,notify:e=>events.push(e),
      trash:({file})=>{
        assert(file.startsWith(home+'/Drafts/'))
        fs.renameSync(file,join(root,randomUUID()))
      }})
    if (!current) app.library.newDocument(threadId)
    current=app
    await app.fromThread({action:'open',threadId})
    return app
  }
  const app=await start(), v=app.current, folder=v.workspace.folder, name=v.doc.name
  const sub=join(folder,'章节'), end=join(folder,'定稿')
  fs.mkdirSync(sub)
  fs.mkdirSync(end)
  const request=(op,body)=>app.request(v,op,{documentId:v.doc.id,version:app.state(v).version,...body})
  const marker=join(sub,'目录入口.md')
  fs.writeFileSync(marker,'')
  const {directories}=await request('documents',{directoryKey:'root'})
  const directoryKey=directories.find(d=>d.name==='章节').key
  fs.unlinkSync(marker)
  async function move(body,path) {
    await request('movedocument',body)
    const {token}=events.at(-1).move
    await app.command({action:'resolveMove',path,decision:{token,choice:'move'}})
  }
  return {app,v,threadId,folder,name,root,sub,end,directoryKey,events,request,move,start}
}

test('rename distinguishes a selected document from same-name rows in other directories',async t=>{
  const {v,folder,sub,name,directoryKey,request}=await setup(t)
  fs.writeFileSync(join(sub,name),'章节正文')
  await request('renamedocument',{directoryKey,targetName:name,previous:name,name:'章节正文'})
  assert.equal(v.doc.path,join(folder,name))
  assert.equal(fs.readFileSync(join(sub,'章节正文.md'),'utf8'),'章节正文')
  await request('create',{name,directoryKey})
  await assert.rejects(request('renamedocument',{directoryKey:'root',previous:name,name:'误改'}),{status:409})
  await request('renamedocument',{directoryKey:'root',targetName:name,previous:name,name:'目录'})
  assert.equal(v.doc.path,join(sub,name))
  assert(fs.existsSync(join(folder,'目录.md')))
  await request('renamedocument',{directoryKey,previous:name,name:'题记'})
  assert.equal(v.doc.path,join(sub,'题记.md'))
})

test('moving the current file inside a task keeps its identity, review, chat and selection after restart',async t=>{
  const {v,folder,name,sub,end,directoryKey,threadId,start,move}=await setup(t)
  const id=v.doc.id
  v.doc.suggest(v.doc.synced,[{before:'',after:'待审'}])
  await move({name},sub)
  assert.equal(v.doc.path,join(sub,name))
  await move({name,directoryKey},end)
  assert.equal(v.doc.id,id)
  assert.equal(v.doc.path,join(end,name))
  assert.equal(v.workspace.folder,folder)
  assert.equal(v.task.data.current,threadId)
  const next=await start(), restored=next.current
  assert.equal(restored.doc.id,id)
  assert.equal(restored.doc.path,join(end,name))
  assert.equal(restored.workspace.folder,folder)
  assert.equal(next.state(restored).suggestions[0].after,'待审')
})

for (const op of ['movedocument','trashdocument']) {
  test(op+' affects only the nested file and selects its own sibling when leaving the task',async t=>{
    const {app,v,folder,root,name,sub,directoryKey,events,request,move}=await setup(t)
    fs.writeFileSync(join(sub,name),'章节正文')
    fs.writeFileSync(join(sub,'同级.md'),'同级')
    await request('select',{name,directoryKey})
    if (op==='movedocument') {
      await move({name,directoryKey},root)
      assert.equal(fs.readFileSync(join(root,name),'utf8'),'章节正文')
    } else {
      await request(op,{name,directoryKey})
      const {path,token}=events.at(-1).trash
      assert.equal(path,join(sub,name))
      await app.command({action:'resolveTrash',decision:{token,choice:'trash'}})
    }
    assert.equal(v.doc.path,join(sub,'同级.md'))
    assert.equal(v.workspace.folder,folder)
    assert(!fs.existsSync(join(sub,name)))
    assert(fs.existsSync(join(folder,name)))
  })
}

test('stale directory keys cannot target a replacement directory or a same-name active file',async t=>{
  const {app,v,root,sub,name,directoryKey,request,events}=await setup(t)
  fs.writeFileSync(join(sub,name),'原文')
  await request('trashdocument',{name,directoryKey})
  const {token}=events.at(-1).trash
  const other=join(root,'备份')
  fs.renameSync(sub,other)
  fs.symlinkSync(other,sub)
  await assert.rejects(app.command({action:'resolveTrash',decision:{token,choice:'trash'}}))
  await assert.rejects(request('movedocument',{name,directoryKey}))
  await assert.rejects(request('renamedocument',{name:'误改',targetName:name,previous:name,directoryKey}))
  assert.equal(fs.readFileSync(join(other,name),'utf8'),'原文')
  assert(fs.existsSync(v.doc.path))
})

test('a separately opened file cannot use a directory key from a bound task',async t=>{
  const {app,root,sub,name,directoryKey}=await setup(t)
  fs.writeFileSync(join(sub,name),'任务中的文件')
  fs.writeFileSync(join(root,name),'独立文件')
  await app.command({action:'open',path:join(root,name)})
  const loose=app.current
  assert(!loose.workspace.bound)
  const body={documentId:loose.doc.id,version:app.state(loose).version,directoryKey,name}
  for (const op of ['movedocument','trashdocument','renamedocument']) {
    await assert.rejects(app.request(loose,op,op==='renamedocument'
      ? {...body,targetName:name,previous:name,name:'误改'} : body),{status:403})
  }
  assert.equal(fs.readFileSync(join(root,name),'utf8'),'独立文件')
  assert.equal(fs.readFileSync(join(sub,name),'utf8'),'任务中的文件')
})
