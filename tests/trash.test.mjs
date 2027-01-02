import test from 'node:test'
import assert from './workbench-assert.mjs'
import fs from 'node:fs'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Workbench} from '../service/workbench.mjs'
import {listMaterials} from '../service/materials.mjs'
import {openDraft} from './folder-actions.mjs'
import {browseFolder} from '../service/folder-browser.mjs'

async function setup(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'forma-remove-')))
  const home=join(root,'profile'), bin=join(root,'bin')
  fs.mkdirSync(bin)
  const events=[], threadId=randomUUID()
  const bridge={async checkOrdinary(){},async close(){}}
  const start=()=>new Workbench({home,bridge,notify:e=>events.push(e),
    trash:({file})=>{
      assert(file.startsWith(home+'/Drafts/'))
      fs.renameSync(file,join(bin,randomUUID()))
    }})
  let app=start()
  const open=async(id=threadId)=>{
    await app.fromThread({action:'open',threadId:id})
    return app.current
  }
  const first=await openDraft(app,threadId)
  const restart=async()=>{await app.close();app=start();return app}
  t.after(async()=>{await app.close();fs.rmSync(root,{recursive:true,force:true})})
  const ask=async(v,op,body={})=>{
    const result=await app.request(v,op,{documentId:v.doc.id,version:app.state(v).version,...body})
    assert.deepEqual(result,{ok:true})
    assert.equal(events.at(-1).event,'confirmTrash')
    return events.at(-1).trash
  }
  const decide=(prompt,choice='trash')=>app.command({action:'resolveTrash',decision:{token:prompt.token,choice}})
  const folders=async v=>(await app.request(v,'folders',{})).folders
  return {app,root,first,open,restart,ask,decide,folders,threadId,bin}
}

test('trashing a selected folder preserves another folder’s editor, history and workbench address',async t=>{
  const {app,first,ask,decide,folders,restart,threadId}=await setup(t)
  app.addresses.pin(12345)
  const original=first.doc, folder=first.workspace.folder, key=first.key
  const board=app.library.workbench(threadId).id
  const other=await openDraft(app)
  const target=other.workspace.folder
  browseFolder(app,first,key,target)
  const choice=(await folders(other)).find(f=>f.current)
  await decide(await ask(other,'trashfolder',{folderKey:choice.key}))
  assert(!fs.existsSync(target))
  const next=await restart()
  const saved=next.library.workbench(threadId)
  assert.equal(saved.id,board)
  assert.equal(saved.workspace.single,true)
  assert.equal(saved.workspace.display.document,original.id)
  assert.deepEqual(saved.workspace.history.map(w=>w.folder),[folder])
  assert.equal(next.resolveView(key).doc.id,original.id)
  assert(fs.existsSync(original.path))
})

test('removing a recent folder survives restart, preserving its files, drafts and binding until reopened',async t=>{
  const {app,first,open,folders,restart,threadId}=await setup(t)
  const second=await openDraft(app), id=second.doc.id
  const entry=(await folders(second)).find(f=>!f.current)
  const remove=folderKey=>app.request(second,'removerecent',{folderKey,documentId:id})
  await assert.rejects(remove(first.workspace.folder),{status:409})
  assert.equal((await remove(entry.key)).folders.length,1)
  await assert.rejects(remove(entry.key),{status:409})
  assert.equal(app.current.doc.id,id)
  assert(fs.existsSync(first.doc.path))
  const next=await restart()
  assert.equal(next.list().drafts.length,2)
  await open(second.task.data.current)
  assert.equal((await folders(next.current)).length,1)
  await next.command({action:'bindFolder',docId:id,path:first.workspace.folder})
  assert.equal(next.current.task.data.current,threadId)
  assert.equal(next.current.doc.id,first.doc.id)
  assert.equal((await folders(next.current)).length,2)
})

test('only native confirmation moves the selected file, preserving shared assets and the active editor',async t=>{
  const {app,first:v,ask,decide,open,restart,threadId}=await setup(t)
  const original=v.doc, path=original.path, folder=v.workspace.folder
  original.suggest(original.synced,[{before:'',after:'旧建议'}])
  fs.mkdirSync(join(folder,'assets'))
  fs.writeFileSync(join(folder,'assets','资料.txt'),'资料')
  const active=v.workspace.select('正文',true)
  const prompt=await ask(v,'trashdocument',{name:original.name})
  assert.equal(prompt.pending,1)
  assert.equal(prompt.path,path)
  await assert.rejects(app.request(v,'resolveTrash',{token:prompt.token,choice:'trash'}),{status:404})
  await assert.rejects(app.fromThread({threadId,action:'trashdocument',name:original.name}))
  await assert.rejects(decide({token:'bad'}),{status:409})
  await decide(prompt,'cancel')
  await assert.rejects(decide(prompt),{status:409})
  assert(fs.existsSync(path))
  await decide(await ask(v,'trashdocument',{name:original.name}))
  assert(!fs.existsSync(path))
  assert.equal(v.doc,active)
  assert.equal((await listMaterials(active,v.workspace)).items[0].name,'资料.txt')
  await restart()
  const restored=await open()
  assert.equal(restored.doc.id,active.id)
  const fresh=restored.workspace.select(path.split('/').at(-1),true)
  assert.notEqual(fresh.id,original.id)
  assert.equal(fresh.data.pending.length,0)
})

test('deleting current and last files keeps the task usable without recreating a file',async t=>{
  const {app,first:v,ask,decide,open,restart}=await setup(t)
  const folder=v.workspace.folder
  fs.writeFileSync(join(folder,'正文.md'),'保留')
  await decide(await ask(v,'trashdocument',{name:v.doc.name}))
  assert.equal(app.state(v).text,'保留')
  const id=v.doc.id
  await decide(await ask(v,'trashdocument',{name:v.doc.name}))
  assert.equal(app.state(v).empty,true)
  assert.deepEqual(fs.readdirSync(folder),[])
  await assert.rejects(app.request(v,'save',{documentId:id,text:'旧页面'}),{status:409})
  assert.deepEqual((await listMaterials(v.doc,v.workspace)).items,[])
  const next=await restart()
  const view=await open()
  assert.equal(next.state(view).empty,true)
  assert.equal(view.workspace.bound,true)
  assert.deepEqual(fs.readdirSync(folder),[])
  const fresh=await next.request(view,'create',{documentId:view.doc.id,name:'正文'})
  assert.equal(fresh.name,'正文.md')
  assert.notEqual(fresh.id,id)
})

test('folder trash targets the exact recent choice, preserves other tasks and retires stale tabs',async t=>{
  const {app,first:v,ask,decide,open,folders,restart,bin}=await setup(t)
  const folder=v.workspace.folder, id=v.doc.id, thread=v.task.data.current
  fs.mkdirSync(join(folder,'assets'))
  fs.writeFileSync(join(folder,'assets','file.txt'),'共享')
  const second=await openDraft(app)
  const key=(await folders(second)).find(f=>!f.current).key
  await assert.rejects(ask(second,'trashfolder',{folderKey:folder}))
  const prompt=await ask(second,'trashfolder',{folderKey:key})
  assert.equal(prompt.path,folder)
  await decide(prompt,'cancel')
  assert(fs.existsSync(folder))
  await decide(await ask(second,'trashfolder',{folderKey:key}))
  assert(!fs.existsSync(folder))
  assert.equal(fs.readFileSync(join(bin,fs.readdirSync(bin)[0],'assets','file.txt'),'utf8'),'共享')
  assert.equal(app.current,second)
  assert.equal((await folders(second)).length,1)
  assert(fs.existsSync(second.doc.path))
  assert.equal(v.task.data.current,thread)
  assert.equal(app.state(v).folderBound,false)
  await assert.rejects(app.request(v,'save',{documentId:id,text:'旧页'}),{status:409})
  const next=await restart()
  const view=await open()
  assert.equal(next.state(view).empty,true)
  assert.equal(view.task.data.current,thread)
  assert(!fs.existsSync(folder))
  const reopened=await open(second.task.data.current)
  const current=(await folders(reopened))[0]
  await decide(await ask(reopened,'trashfolder',{folderKey:current.key}))
  assert.equal((await folders(view)).length,0)
})

test('all tasks can trash a non-recent folder only after native confirmation for that exact row',async t=>{
  const {app,first,folders,ask,decide,bin}=await setup(t)
  const source=await openDraft(app), active=source.doc, thread=source.task.data.current
  const folder=first.workspace.folder
  const entry=(await folders(source)).find(f=>!f.current)
  await app.request(source,'removerecent',{documentId:active.id,folderKey:entry.key})
  assert.deepEqual((await folders(source)).map(f=>f.name),[source.workspace.name])
  const tasks=async()=>(await app.request(source,'tasks',{})).folders
  const {key:folderKey}=(await tasks()).find(f=>f.name===entry.name)
  await assert.rejects(ask(first,'trashfolder',{folderKey}),{status:409})
  await assert.rejects(ask(source,'trashfolder',{folderKey:entry.key}),{status:409})
  const prompt=await ask(source,'trashfolder',{folderKey})
  assert.equal(prompt.path,folder)
  assert(prompt.folder)
  await decide(prompt,'cancel')
  await assert.rejects(decide(prompt),{status:409})
  assert(fs.existsSync(folder))
  assert.deepEqual(fs.readdirSync(bin),[])
  await decide(await ask(source,'trashfolder',{folderKey}))
  assert(!fs.existsSync(folder))
  assert.equal(fs.readdirSync(bin).length,1)
  await assert.rejects(ask(source,'trashfolder',{folderKey}),{status:409})
  assert.deepEqual((await tasks()).map(f=>f.name),[source.workspace.name])
  assert.equal(app.current,source)
  assert.equal(source.doc,active)
  assert.equal(source.task.data.current,thread)
  assert(fs.existsSync(active.path))
})

test('stale confirmations, links, collisions and unavailable Trash are non-destructive',async t=>{
  const {app,first:v,ask,decide,root,folders,bin}=await setup(t)
  const file=v.doc.path, name=v.doc.name, folder=v.workspace.folder
  const outside=join(root,'其他.md')
  fs.writeFileSync(outside,'其他')
  fs.symlinkSync(outside,join(folder,'链接.md'))
  fs.linkSync(outside,join(folder,'硬链接.md'))
  for (const invalid of ['链接.md','硬链接.md','../其他.md',outside,'assets/file.md','.隐藏.md']) {
    await assert.rejects(ask(v,'trashdocument',{name:invalid}))
  }
  const old=await ask(v,'trashdocument',{name})
  fs.writeFileSync(file,'已更新')
  await assert.rejects(decide(old),{status:409})
  const key=(await folders(v))[0].key
  const folderPrompt=await ask(v,'trashfolder',{folderKey:key})
  fs.renameSync(folder,folder+' 原')
  fs.mkdirSync(folder)
  fs.writeFileSync(file,'已更新')
  await assert.rejects(decide(folderPrompt),{status:409})
  app.trash=()=>{throw Error('模拟失败')}
  v.workspace.select('另一篇',true)
  const before=fs.readFileSync(app.library.indexPath,'utf8')
  await assert.rejects(decide(await ask(v,'trashdocument',{name:v.doc.name})),/模拟失败/)
  assert.equal(fs.readFileSync(app.library.indexPath,'utf8'),before)
  assert.equal(v.doc.name,'另一篇.md')
  assert.equal(fs.readFileSync(file,'utf8'),'已更新')
  assert.equal(fs.readFileSync(outside,'utf8'),'其他')
  assert.deepEqual(fs.readdirSync(bin),[])
})

test('restart restores the original task if trash stopped after committing the removal index',async t=>{
  const {app,first,ask,decide,restart,open}=await setup(t)
  const doc=first.doc
  doc.suggest(doc.synced,[{before:'',after:'未删除'}])
  const index=app.library.indexPath
  app.trash=()=>{
    // Simulate an unavailable index during rollback. No native move took place.
    app.library.indexPath=join(app.library.home,'missing','library.json')
    throw new Error('interrupted')
  }
  await assert.rejects(decide(await ask(first,'trashdocument',{name:doc.name})))
  app.library.indexPath=index
  for (let attempt=0;attempt<2;attempt++) {
    const next=await restart()
    assert.equal(next.library.index.find(r=>r.id===doc.id).path,doc.path)
    const restored=await open()
    assert.equal(restored.doc.id,doc.id)
    assert.deepEqual(restored.doc.data.pending.map(s=>s.after),['未删除'])
    assert.equal(fs.readFileSync(doc.path,'utf8'),'')
  }
})

test('a lost Trash acknowledgement never reconnects a replacement file to the old review',async t=>{
  const {app,first,ask,decide,restart,open,bin}=await setup(t)
  const original=first.doc, file=original.path
  original.suggest(original.synced,[{before:'',after:'只属于旧稿'}])
  app.trash=()=>{
    fs.renameSync(file,join(bin,'旧稿.md'))
    fs.writeFileSync(file,'外部新建')
    throw Error('response lost')
  }
  await assert.rejects(decide(await ask(first,'trashdocument',{name:first.doc.name})))
  assert(!JSON.parse(fs.readFileSync(app.library.indexPath)).records.some(item=>item.path===file))
  assert.throws(()=>app.library.requireCurrentIndex(),/重启/)
  assert.throws(()=>app.state(first),/重启/)
  const next=await restart(), restored=await open()
  const fresh=restored.doc
  assert.equal(next.state(restored).name,original.name)
  assert.notEqual(fresh.id,original.id)
  assert.equal(fresh.state().text,'外部新建')
  assert.deepEqual(fresh.state().suggestions,[])
})
