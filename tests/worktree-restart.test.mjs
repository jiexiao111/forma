import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {serve} from '../service/http.mjs'

const name='发布说明.md'
async function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-worktree-restart-')))
  const home=join(root,'home'), main=join(root,'main'), old=join(root,'feature'), active=join(root,'feature-other')
  let app,server
  async function stop() {
    if (server) await new Promise(done=>{ server.close(done); server.closeAllConnections() })
    await app?.close()
  }
  t.after(async()=>{ await stop(); rmSync(root,{recursive:true,force:true}) })
  async function restart(offline) {
    await stop()
    offline?.()
    app=new Workbench({home,bridge:{
      async checkOrdinary(){}, async verify(){}, async projects(){ return [] },
      async read(){ return {turns:[],busy:false} }, async close(){}
    }})
    server=await serve(app)
    return app
  }
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd,env:{PATH:process.env.PATH,HOME:root,GIT_CONFIG_NOSYSTEM:'1'},stdio:'pipe'})
  mkdirSync(main)
  git(main,'init','-b','main')
  git(main,'commit','--allow-empty','-m','base')
  git(main,'worktree','add','-b','feature',old)
  writeFileSync(join(old,name),'同一份正文')
  git(old,'add',name)
  git(old,'commit','-m','write')
  git(main,'merge','--ff-only','feature')
  git(main,'worktree','add','--detach',active)
  return {app:await restart(),restart,main,active,old,remove:()=>git(main,'worktree','remove',old)}
}

async function get(url,status=200) {
  const response=await fetch(url+'state',{headers:{Connection:'close'}})
  assert.equal(response.status,status)
  return response.json()
}

const openFile=(app,path)=>app.command({action:'manageFile',file:{path,operation:'open',folder:false}})

test('periodic removal retires only the merged worktree and its file and chat URLs across a service restart',async t=>{
  const {app,restart,main,active,old,remove}=await setup(t)
  async function bind(folder) {
    const ordinary=randomUUID(), managed=randomUUID(), path=join(folder,name)
    const doc=app.library.open({path},ordinary)
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
    doc.attach(managed)
    doc.suggest(doc.synced,[{before:'正文',after:managed}],managed)
    const view=app.view(doc)
    const {url}=await openFile(app,path)
    await app.fileSelection.pending
    assert.equal((await get(url)).id,doc.id)
    return {doc,folder,path,ordinary,managed,urls:[url,view.urlFor(null),view.urlFor(ordinary),view.urlFor(managed)]}
  }
  const retained=[await bind(main),await bind(active)]
  const retired=await bind(old), {doc}=retired
  const catalog=async workbench=>(await workbench.command({action:'allFiles'})).folders
    .filter(row=>row.documents.includes(name)).map(row=>row.path).sort()
  assert.deepEqual(await catalog(app),[main,active,old].sort())
  remove()
  await app.sweepWorktrees()
  assert.equal(app.library.ordinaryOwner(retired.ordinary).id,doc.id)
  assert(existsSync(doc.metadata))
  await app.sweepWorktrees()
  async function verify(workbench) {
    const {library}=workbench
    assert.deepEqual(await catalog(workbench),[main,active].sort())
    assert.deepEqual(workbench.list().recent.map(item=>item.path).sort(),retained.map(item=>item.path).sort())
    assert.equal(library.folderOwners().has(old),false)
    assert.equal(library.ordinaryOwner(retired.ordinary),undefined)
    assert.equal(library.managedBinding(retired.managed),undefined)
    assert.equal(library.opened.has(doc.id),false)
    assert.equal(workbench.views.has(doc.id),false)
    assert.notEqual(workbench.current?.task.id,doc.id)
    assert.notEqual(workbench.fileSelection?.doc.id,doc.id)
    assert(![...workbench.access.values()].some(view=>view.doc.id===doc.id))
    assert.equal(existsSync(doc.metadata),false)
    assert.equal(existsSync(doc.cwd),false)
    assert(!readFileSync(library.indexPath,'utf8').includes(doc.id))
    assert(!readFileSync(workbench.addresses.file,'utf8').includes(doc.id))
    for (const url of retired.urls) await get(url,404)
    for (const item of retained) {
      assert.equal(readFileSync(item.path,'utf8'),'同一份正文')
      assert.equal(library.folderOwners().get(item.folder).id,item.doc.id)
      assert.equal(library.ordinaryOwner(item.ordinary).id,item.doc.id)
      assert.equal(library.managedBinding(item.managed),item.doc.id)
      for (const url of item.urls) {
        const state=await get(url)
        assert.equal(state.id,item.doc.id)
        assert.deepEqual(state.suggestions.map(s=>s.after),[item.managed])
      }
    }
  }
  await verify(app)
  await verify(await restart())
})

test('retiring a task created from an ordinary draft preserves the original file, proposal and file URL',async t=>{
  const {app,restart,old,remove}=await setup(t)
  const thread=randomUUID(), draft=app.library.newDocument(thread)
  draft.save({version:draft.state().version,text:'独立草稿'})
  draft.suggest(draft.synced,[{before:'草稿',after:'待审稿'}],thread)
  const {url}=await openFile(app,draft.path)
  await app.fileSelection.pending
  const view=app.view(draft), taskURL=view.url
  view.workspace.bind(old)
  assert.equal((await get(taskURL)).text,'同一份正文')
  // A removal while Forma is offline must work from saved evidence.
  const next=await restart(remove)
  await next.sweepWorktrees()
  await next.sweepWorktrees()
  async function verify(workbench) {
    assert.equal(workbench.library.folderOwners().has(old),false)
    assert.equal(workbench.library.ordinaryOwner(thread),undefined)
    await get(taskURL,404)
    const state=await get(url)
    assert.equal(state.id,draft.id)
    assert.equal(state.text,'独立草稿')
    assert.deepEqual(state.suggestions.map(s=>s.after),['待审稿'])
    assert.equal(state.session.bound,false)
  }
  await verify(next)
  await verify(await restart())
})
