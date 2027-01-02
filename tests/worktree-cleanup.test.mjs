import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {browseFolder} from '../service/folder-browser.mjs'

function setup(t) {
  const root=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'forma-cleanup-')))
  const home=join(root,'home'),main=join(root,'main'),tree=join(root,'linked')
  let app
  t.after(async()=>{ await app?.close(); fs.rmSync(root,{recursive:true,force:true}) })
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd:main,stdio:'pipe',env:{HOME:root,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,GIT_CONFIG_NOSYSTEM:'1'}})
  fs.mkdirSync(main)
  git('init','-q')
  fs.writeFileSync(join(main,'one.md'),'one')
  fs.writeFileSync(join(main,'two.md'),'two')
  git('add','.')
  git('commit','-qm','base')
  git('worktree','add','--detach',tree)
  const start=()=>{
    app=new Workbench({home,bridge:{async close(){}}})
    app.addresses.pin(12345)
    return app
  }
  function bind(folder,thread=randomUUID()) {
    const doc=app.library.open({path:join(folder,'one.md')},thread)
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
    return doc
  }
  return {app:start(),home,tree,main,bind,remove:()=>git('worktree','remove',tree),
    restart:async()=>{ await app.close(); return start() }}
}

async function twice(app) {
  await app.sweepWorktrees()
  await app.sweepWorktrees()
}

test('an expired checkout cannot retire a workbench retaining another folder and its displayed document',async t=>{
  const {app,tree,main,bind,remove,restart}=setup(t)
  const owner=bind(main), thread=owner.data.current, view=app.view(owner)
  const key=view.key, board=app.library.workbench(thread).id
  owner.suggest(owner.synced,[{before:'one',after:'review'}],thread)
  browseFolder(app,view,key,tree)
  remove()
  await twice(app)
  const next=await restart()
  const saved=next.library.workbench(thread)
  assert.equal(saved.id,board)
  assert.equal(saved.workspace.single,true)
  assert.equal(saved.workspace.display.document,owner.id)
  assert.deepEqual(saved.workspace.history.map(w=>w.folder),[main])
  const page=next.resolveView(key)
  assert.equal(page.doc.id,owner.id)
  assert.equal(page.doc.data.pending.length,1)
  assert.equal(fs.readFileSync(owner.path,'utf8'),'one')
})

test('a background page in another folder prevents retirement of shared legacy credentials',async t=>{
  const {app,tree,main,bind,remove,restart}=setup(t)
  const owner=bind(tree), ordinary=owner.data.current, managed=randomUUID()
  owner.attach(managed)
  const view=app.view(owner), key=view.keyFor(ordinary)
  browseFolder(app,view.forThread(ordinary),key,main)
  const before=app.library.workbench(ordinary)
  remove()
  await twice(app)
  const next=await restart()
  assert.equal(next.library.workbench(ordinary).id,before.id)
  assert.equal(next.library.workbench(ordinary).workspace.folder,main)
  assert.equal(next.library.managedBinding(managed),owner.id)
  assert.equal(next.addresses.threads.get(key),ordinary)
})

test('a shared folder loses stale members but keeps its owner, remaining selection and session',async t=>{
  const {app,tree,main,bind,remove,restart}=setup(t)
  const owner=bind(main), thread=owner.data.current, view=app.view(owner)
  const gone=app.library.open({path:join(tree,'one.md')})
  app.library.select(owner,{...owner.workspace,members:[owner.id,gone.id]})
  const key=view.key
  remove()
  await twice(app)
  for (const next of [app,await restart()]) {
    const info=next.library.ordinaryOwner(thread)
    assert.deepEqual(info.workspace.members,[owner.id])
    assert.equal(info.workspace.activeId,owner.id)
    assert.equal(next.addresses.owners.get(key),owner.id)
    assert.equal(next.library.index.some(item=>item.id===gone.id),false)
  }
})

test('two task owners sharing a folder and an unproven folder survive loss of the last document',async t=>{
  const {app,tree,bind,remove,restart}=setup(t)
  const owner=bind(tree), first=owner.data.current
  const other=app.library.independentTask(owner,{folderBound:true})
  const second=randomUUID()
  other.attach(second)
  const unknown=app.library.newDocument(randomUUID())
  const sub=join(tree,'sub')
  fs.mkdirSync(sub)
  app.library.select(unknown,{folder:sub,activeId:owner.id,members:[owner.id]})
  const unknownId=unknown.data.current
  const view=app.view(owner)
  owner.suggest(owner.synced,[{before:'one',after:'review'}],first)
  remove()
  // An old library never recorded proof for this particular folder.
  const snapshot=structuredClone(app.library.index)
  delete snapshot.find(item=>item.id===unknown.id).workspace.worktree
  fs.writeFileSync(app.library.indexPath,JSON.stringify(snapshot))
  const next=await restart()
  await twice(next)
  await twice(next)
  const restored=await restart()
  for (const [thread,folder] of [[first,tree],[unknownId,sub]]) {
    const item=restored.library.ordinaryOwner(thread)
    assert.equal(item.workspace.folder,folder)
    assert.deepEqual(item.workspace.members,[])
    assert.equal(item.workspace.activeId,null)
  }
  assert.equal(restored.library.managedBinding(second),other.id)
  assert.equal(restored.addresses.owners.get(view.taskKey),owner.id)
  assert.equal(restored.library.ordinaryOwner(first).path,undefined)
  const record=JSON.parse(fs.readFileSync(owner.metadata))
  assert.deepEqual(record.pending,[])
  assert.deepEqual(record.sources,[])
  assert(!fs.existsSync(join(owner.cwd,'current.md')))
})

test('prune only a missing file after deregistration, keeping live and unindexed Markdown',async t=>{
  const {app,tree,bind,restart}=setup(t)
  const owner=bind(tree), thread=owner.data.current, view=app.view(owner)
  const live=view.workspace.select('two.md')
  const fileKey=app.addresses.keyFor('file:'+owner.id),taskKey=view.key
  // Simulate Git pruning a registration while a partial copy is still on disk.
  fs.renameSync(owner.workspace.worktree.admin,join(app.library.home,'unregistered'))
  fs.unlinkSync(join(tree,'.git'))
  fs.unlinkSync(owner.path)
  await twice(app)
  assert.equal(owner.path,undefined)
  assert.equal(app.addresses.owners.has(fileKey),false)
  assert.equal(app.addresses.owners.get(taskKey),owner.id)
  assert.equal(app.state(view).text,'two')
  assert.deepEqual(owner.workspace.members,[live.id])
  const extra=join(tree,'other.markdown')
  fs.writeFileSync(extra,'unindexed')
  fs.unlinkSync(live.path)
  await twice(app)
  assert(app.state(view).empty)
  assert.equal(app.library.ordinaryOwner(thread).id,owner.id)
  const next=await restart()
  await twice(next)
  assert.equal(fs.readFileSync(extra,'utf8'),'unindexed')
  assert(next.library.folderOwners().has(tree))
  fs.unlinkSync(extra)
  await next.sweepWorktrees()
  assert(next.library.folderOwners().has(tree))
  await next.sweepWorktrees()
  assert.equal(next.library.index.length,0)
})

test('lost access resets confirmation, simultaneous checks share one round and shutdown cancels timers',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {app,tree,bind,remove}=setup(t)
  const doc=bind(tree)
  fs.renameSync(tree,tree+'-offline')
  await twice(app)
  assert.equal(app.library.index[0].id,doc.id)
  fs.renameSync(tree+'-offline',tree)
  assert.equal(doc.state().text,'one')
  remove()
  const first=app.sweepWorktrees()
  assert.equal(app.sweepWorktrees(),first)
  await first
  const common=doc.workspace.worktree.common
  fs.renameSync(common,common+'-offline')
  await app.sweepWorktrees()
  fs.renameSync(common+'-offline',common)
  t.mock.timers.tick(10000)
  await app.sweeping
  assert.equal(app.library.index.length,1)
  t.mock.timers.tick(15*60000)
  await app.sweeping
  assert.equal(app.library.index.length,0)
  await app.close()
  t.mock.timers.tick(15*60000)
  assert.equal(app.sweeping,undefined)
})

test('a failed index replacement keeps all originals, a later interruption resumes only private cleanup',async t=>{
  const {app,tree,bind,remove,restart}=setup(t)
  const doc=bind(tree), key=app.view(doc).key
  const extra=join(doc.cwd,'keep.txt')
  fs.writeFileSync(extra,'keep')
  remove()
  await app.sweepWorktrees()
  const original=fs.renameSync
  const fail=t.mock.method(fs,'renameSync',(from,to)=>{
    if (to===app.library.indexPath) throw Error('index interrupted')
    return original(from,to)
  })
  syncBuiltinESMExports()
  try { await assert.rejects(app.sweepWorktrees(),/index interrupted/) }
  finally { fail.mock.restore(); syncBuiltinESMExports() }
  const next=await restart()
  assert.equal(next.library.index[0].id,doc.id)
  assert.equal(next.addresses.owners.get(key),doc.id)
  assert(fs.existsSync(doc.metadata))
  await next.sweepWorktrees()
  const unlink=fs.unlinkSync
  const stop=t.mock.method(fs,'unlinkSync',file=>{
    if (file===doc.metadata) throw Error('cleanup interrupted')
    return unlink(file)
  })
  await assert.rejects(next.sweepWorktrees(),/cleanup interrupted/)
  stop.mock.restore()
  assert.equal(next.library.index.length,0)
  assert(fs.existsSync(doc.metadata))
  const last=await restart()
  assert.equal(last.library.index.length,0)
  assert.equal(last.addresses.owners.has(key),false)
  assert(!fs.existsSync(doc.metadata))
  assert.equal(fs.readFileSync(extra,'utf8'),'keep')
  assert(!fs.existsSync(join(doc.cwd,'current.md')))
  assert(!fs.existsSync(join(doc.cwd,'AGENTS.md')))
})

test('legacy live documents learn their tree, previously missing and non-Git files remain unclassified',async t=>{
  const {app,tree,main,bind,remove,restart}=setup(t)
  const doc=bind(tree), primary=bind(main)
  const lost=app.library.open({path:join(tree,'two.md')})
  const snapshot=structuredClone(app.library.index)
  for (const item of snapshot) {
    delete item.worktree
    if (item.workspace) delete item.workspace.worktree
  }
  fs.writeFileSync(app.library.indexPath,JSON.stringify(snapshot))
  fs.unlinkSync(lost.path)
  const next=await restart()
  await next.sweepWorktrees()
  assert.equal(next.library.index.find(item=>item.id===doc.id).worktree.root,tree)
  assert(!next.library.index.find(item=>item.id===lost.id).worktree)
  fs.writeFileSync(lost.path,'two')
  remove()
  fs.unlinkSync(primary.path)
  await twice(next)
  assert(next.library.index.find(item=>item.id===lost.id).path)
  assert(next.library.index.find(item=>item.id===primary.id).path)
  assert.equal(next.library.index.find(item=>item.id===doc.id).path,undefined)
  assert(next.library.folderOwners().has(tree))
})

test('an unsafe private copy cannot block startup or restore a retired chat on a surviving draft',async t=>{
  const {app,tree,main,bind,remove,restart}=setup(t)
  const primary=bind(main)
  const thread=randomUUID(),draft=app.library.newDocument(thread)
  const view=app.view(draft)
  view.workspace.bind(tree)
  const stale=view.doc, key=view.key
  const copy=join(stale.cwd,'current.md')
  fs.unlinkSync(copy)
  fs.symlinkSync(primary.path,copy)
  remove()
  await app.sweepWorktrees()
  await assert.rejects(app.sweepWorktrees(),/私有记录/)
  assert.equal(app.library.open({docId:draft.id}).data.sessions.length,0)
  assert.equal(app.library.ordinaryOwner(thread),undefined)
  const next=await restart()
  assert.equal(next.library.open({docId:primary.id}).state().text,'one')
  assert.equal(next.library.open({docId:draft.id}).data.sessions.length,0)
  assert.equal(next.addresses.owners.has(key),false)
  assert(fs.lstatSync(copy).isSymbolicLink())
  const other=tree+'-other'
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','worktree',...args],
    {cwd:main,stdio:'pipe',env:{PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,GIT_CONFIG_GLOBAL:'/dev/null'}})
  git('add','--detach',other)
  const doc=bind(other)
  git('remove',other)
  await next.sweepWorktrees()
  await assert.rejects(next.sweepWorktrees(),/私有记录/)
  assert(!fs.existsSync(doc.metadata))
  assert(!next.library.folderOwners().has(other))
  fs.unlinkSync(copy)
  await next.sweepWorktrees()
  assert.equal(fs.readFileSync(primary.path,'utf8'),'one')
  assert(!fs.existsSync(stale.cwd))
})

test('a single-file chat retires when the remaining document disappears in a later round',async t=>{
  const {app,home,tree,bind,restart}=setup(t)
  const owner=bind(tree), thread=owner.data.current
  const second=app.library.open({path:join(tree,'two.md')})
  const view=app.view(owner)
  view.workspace.activate(second,false)
  const key=view.key
  assert(view.task.workspace.single)
  fs.renameSync(owner.worktree.admin,join(home,'detached'))
  fs.unlinkSync(join(tree,'.git'))
  fs.unlinkSync(second.path)
  await twice(app)
  assert.deepEqual(owner.workspace.members,[owner.id])
  assert.equal(owner.workspace.activeId,null)
  assert.equal(app.addresses.owners.get(key),owner.id)
  fs.unlinkSync(owner.path)
  await twice(app)
  const next=await restart()
  assert.equal(next.library.ordinaryOwner(thread),undefined)
  assert.equal(next.addresses.owners.has(key),false)
  assert.equal(next.library.index.length,0)
})

test('an in-flight session retains its last member until the owner is idle',async t=>{
  const {app,tree,remove}=setup(t)
  const file=app.library.open({path:join(tree,'one.md')})
  const owner=app.library.independentTask(file),view=app.view(owner)
  view.sessionOperation='connect'
  remove()
  await twice(app)
  assert.deepEqual(owner.workspace.members,[file.id])
  assert(app.library.opened.has(file.id))
  delete view.sessionOperation
  await app.sweepWorktrees()
  assert.equal(app.library.index.length,0)
})

for (const observation of ['reopen','poll','periodic check']) {
  test('a different repository using the old path stays protected after '+observation+' and disconnection',async t=>{
    const {app,tree,home,bind,remove,restart}=setup(t)
    const owner=bind(tree),thread=owner.data.current, key=app.view(owner).key
    remove()
    await app.sweepWorktrees()
    const replacement=join(home,'repo')
    fs.mkdirSync(replacement)
    const git=(...args)=>execFileSync('/usr/bin/git',['-c','user.name=Test','-c','user.email=test@example.org',...args],
      {cwd:replacement,stdio:'pipe',env:{HOME:home,PATH:process.env.PATH,TMPDIR:process.env.TMPDIR,GIT_CONFIG_NOSYSTEM:'1'}})
    git('init','-q')
    git('commit','--allow-empty','-qm','other')
    git('worktree','add','--detach',tree)
    fs.writeFileSync(owner.path,'new')
    if (observation!=='periodic check') {
      const doc=observation==='reopen' ? app.library.open({path:owner.path}) : owner
      assert.equal(app.state(app.view(doc)).text,'new')
      doc.suggest(doc.synced,[{before:'new',after:'replacement'}],thread)
    } else await app.sweepWorktrees()
    fs.renameSync(tree,tree+'-offline')
    const next=await restart()
    await twice(next)
    assert.equal(next.library.ordinaryOwner(thread).id,owner.id)
    assert.equal(next.addresses.owners.get(key),owner.id)
    fs.renameSync(tree+'-offline',tree)
    const state=next.library.open({docId:owner.id}).state()
    assert.equal(state.text,'new')
    if (observation!=='periodic check') assert.equal(state.suggestions[0].after,'replacement')
  })
}
