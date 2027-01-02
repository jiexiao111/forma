import test from 'node:test'
import assert from './workbench-assert.mjs'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Workbench } from '../service/workbench.mjs'
import { decideFolder, openDraft } from './folder-actions.mjs'

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-projects-')))
  const home=join(root,'profile')
  const projects=['a','b'].map(folder=>{
    const path=join(root,folder)
    mkdirSync(path)
    return {id:randomUUID(),name:'写作',path}
  })
  const created=[],verified=[]
  const bridge={
    projects:async()=>projects,
    create:async args=>{created.push(args);return randomUUID()},
    verify:async args=>{verified.push(args);return true},
    read:async()=>({busy:false,turns:[]}),
    close:async()=>{}
  }
  function start() {
    const app=new Workbench({home,bridge})
    app.origin='http://127.0.0.1'
    return app
  }
  let app=start()
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true})})
  const restart=async()=>{await app.close();app=start();return app}
  return {app,projects,created,verified,restart,home,root}
}
const select=(app,projectId)=>app.command({action:'setDefaultProject',projectId})
const setMode=(app,mode)=>app.command({action:'setDefaultSessionMode',mode})

test('the automatic mode persists separately from the project and applies only when creating a chat',async t=>{
  const {app,projects:[a,b],created,restart}=setup(t)
  assert.equal((await app.command({action:'list'})).defaultSessionMode,'readonly')
  await app.command({action:'newDraft'})
  const first=app.current.doc.path, old=app.current.task.data.current
  assert.deepEqual(await setMode(app,'ordinary'),{defaultSessionMode:'ordinary'})
  await select(app,a.id)
  assert.equal(app.current.task.data.current,old)
  assert.equal(app.state(app.current).session.kind,'readonly')
  const next=await restart()
  assert.equal(next.list().defaultSessionMode,'ordinary')
  await next.command({action:'open',path:first})
  assert.equal(next.current.task.data.current,old)
  assert.equal(created.length,1)
  await next.command({action:'newDraft'})
  assert.equal(created[1].kind,'ordinary')
  assert.equal(created[1].cwd,a.path)
  const path=join(b.path,'已有文档.md')
  writeFileSync(path,'原稿')
  await next.command({action:'open',path})
  assert.equal(created[2].kind,'ordinary')
  assert.equal(created[2].cwd,b.path)
  await setMode(next,'readonly')
  assert.equal(next.state(next.current).session.kind,'ordinary')
  const reset=await restart()
  assert.equal(reset.list().defaultSessionMode,'readonly')
  assert.equal(reset.list().defaultProject.id,a.id)
  await reset.command({action:'new'})
  assert.equal(reset.state(reset.current).session.kind,'readonly')
  assert.equal(created[3].project.id,a.id)
})

test('missing, malformed or unwritable mode preferences cannot silently enable Codex defaults',async t=>{
  const {app,home,restart}=setup(t)
  await assert.rejects(setMode(app,'write'),/请选择/)
  await assert.rejects(app.fromThread({action:'setDefaultSessionMode',mode:'ordinary'}))
  const path=join(home,'default-session-mode.json')
  for (const invalid of ['{','"write"','true']) {
    writeFileSync(path,invalid)
    assert.equal((await restart()).list().defaultSessionMode,'readonly')
  }
  unlinkSync(path)
  mkdirSync(path)
  const next=await restart()
  await assert.rejects(setMode(next,'ordinary'))
  assert.equal(next.list().defaultSessionMode,'readonly')
})

test('creating a conversation for a new folder uses the selected automatic mode and destination project',async t=>{
  const {app,projects:[target],created}=setup(t)
  await app.command({action:'newDraft'})
  const source=app.current
  await setMode(app,'ordinary')
  const {confirmation}=await app.command({action:'bindFolder',docId:source.task.id,path:target.path})
  await decideFolder(app,confirmation,'new')
  assert.equal(created[1].kind,'ordinary')
  assert.equal(created[1].cwd,target.path)
  assert.equal(app.state(source).session.kind,'readonly')
  assert.equal(app.state(app.current).session.kind,'ordinary')
})

test('cancelling the project picker before creating or moving a chat leaves the destination empty and the source bound',async t=>{
  const {app,projects,created}=setup(t)
  await app.command({action:'newDraft'})
  const source=app.current, folder=source.workspace.folder, thread=source.task.data.current
  const path=projects[0].path
  projects.push({...projects[0],id:randomUUID()})
  let prompts=0
  app.chooseProject=async()=>{prompts++}
  app.bridge.rebind=async()=>assert.fail('a cancelled choice must not start a move')
  for (const choice of ['new','rebind']) {
    const {confirmation}=await app.command({action:'bindFolder',docId:source.task.id,path})
    assert.deepEqual(await decideFolder(app,confirmation,choice),{cancelled:true})
    assert.equal(app.current,source)
    assert.equal(source.workspace.folder,folder)
    assert.equal(source.task.data.current,thread)
    assert.equal(created.length,1)
    assert.deepEqual(readdirSync(path),[])
  }
  assert.equal(prompts,2)
})

test('menu open uses the nearest containing project and keeps sibling task conversations separate',async t=>{
  const {app,projects,root,created,restart}=setup(t)
  const [parent,other]=projects
  await select(app,other.id)
  const nested={id:randomUUID(),name:'写作',path:join(parent.path,'子工程')}
  projects.push(nested)
  const files=[join(nested.path,'正文.md'),join(nested.path,'文章','提纲.md'),
    join(nested.path,'访谈','提纲.md'),join(parent.path,'子工程备份','另一篇.md'),join(root,'a-backup','其他.md')]
  for (const path of files) {
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,'测试')
    await app.command({action:'open',path})
  }
  assert.deepEqual(created.map(c=>c.project?.id),[nested.id,nested.id,nested.id,parent.id,undefined])
  assert.equal(created[1].project.path,nested.path)
  assert.equal(new Set(created.map(c=>c.cwd)).size,5)
  assert.equal(app.library.defaultProject.id,other.id)
  const next=await restart()
  next.bridge.projects=async()=>{assert.fail('reusing an existing chat must skip project lookup')}
  const reopened=await next.command({action:'open',path:files[1]})
  const sibling=join(dirname(files[1]),'正文.md')
  writeFileSync(sibling,'第二篇')
  const result=await next.command({action:'open',path:sibling})
  assert.match(result.url,/^codex:/)
  assert.equal(result.url,reopened.url)
  assert.equal(next.current.doc.path,sibling)
  assert.equal(created.length,5)
})

test('matching by the real directory supports secondary roots and does not change the menu default',async t=>{
  const {app,root,projects,created}=setup(t)
  const [a,b]=projects
  const alias=join(root,'别名')
  symlinkSync(a.path,alias)
  const extra={...b,path:alias}
  app.bridge.projects=async options=>options?.allRoots ? [b,extra] : [b]
  const path=join(a.path,'正文.md')
  writeFileSync(path,'正文')
  await app.command({action:'open',path})
  assert.equal(created[0].project.id,b.id)
  assert.equal(created[0].project.path,a.path)
  assert.equal(app.library.defaultProject,null)
  const menu=await app.command({action:'projects'})
  assert.deepEqual(menu.projects,[b])
  assert.equal(menu.recent[0].directory,'a')
})

test('the nearest secondary roots use a matching default or a one-time choice with distinct main paths',async t=>{
  const {app,projects,root,created}=setup(t)
  const [a,b]=projects, parent={id:randomUUID(),name:'外层',path:join(root,'外层')}
  const folder=join(parent.path,'共享')
  mkdirSync(folder,{recursive:true})
  const primary=[a,b,parent]
  app.bridge.projects=async ({allRoots}={})=>allRoots ? [a,{...a,path:folder},b,{...b,path:folder},parent] : primary
  const prompts=[]
  app.chooseProject=async prompt=>{prompts.push(prompt);return prompts.length===1 ? a.id : b.id}
  // A choice for one task must not become a preference for the shared root.
  for (const [i,project] of [b,parent,parent].entries()) {
    if (app.library.defaultProject?.id!==project.id) await select(app,project.id)
    const path=join(folder,'任务'+i,'正文.md')
    mkdirSync(dirname(path))
    writeFileSync(path,'正文')
    await app.command({action:'open',path})
    assert.equal(app.library.defaultProject.id,project.id)
  }
  assert.deepEqual(created.map(c=>[c.project.id,c.project.path]),[[b.id,folder],[a.id,folder],[b.id,folder]])
  assert.equal(prompts.length,2)
  for (const prompt of prompts) {
    assert.deepEqual(new Map(prompt.projects.map(p=>[p.id,p.path])),new Map([[a.id,a.path],[b.id,b.path]]))
  }
})

test('native recent documents show their own project and folder without changing file paths or order',async t=>{
  const {app,projects,root,created}=setup(t)
  const nested=join(projects[0].path,'01_forma')
  projects.push({id:randomUUID(),name:'显示名称',path:nested})
  const sources=[join(nested,'提纲.md'),join(nested,'文档','提纲.md'),join(projects[1].path,'草稿箱','面试','提纲.md'),
    join(root,'其他','笔记','提纲.md')]
  for (const path of sources) {
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,'内容')
    app.library.open({path})
  }
  const before=JSON.stringify(app.library.index)
  const {recent}=await app.command({action:'projects'})
  assert.deepEqual(recent.map(doc=>doc.directory),['其他/笔记','b/草稿箱/面试','01_forma/文档','01_forma'])
  assert.deepEqual(recent.map(doc=>doc.path),sources.toReversed())
  assert.equal(JSON.stringify(app.library.index),before)
  assert.equal(created.length,0)
  app.bridge.projects=async()=>{throw Error('offline')}
  await assert.rejects(app.command({action:'projects'}))
  assert.deepEqual((await app.command({action:'list'})).recent,recent)
})

test('native recent drafts show the correct home before the project menu loads',async t=>{
  const {app,projects,restart}=setup(t)
  app.library.newDocument()
  await select(app,projects[1].id)
  app.library.newDocument()
  const next=await restart()
  assert.deepEqual(next.list().recent.map(doc=>doc.directory),['b/草稿箱/未命名','本机草稿箱/未命名'])
})

test('multiple equally close projects require a matching preference and support retry',async t=>{
  const {app,projects,created}=setup(t)
  const [a,b]=projects
  const other={...a,id:randomUUID()}
  await select(app,b.id)
  projects.push(other)
  const path=join(a.path,'正文.md')
  writeFileSync(path,'保留')
  const result=await app.command({action:'open',path})
  assert.equal(result.url,result.browserUrl)
  assert.match(result.warning,/多个 Codex 工程/)
  assert.equal(created.length,0)
  assert.equal(app.state(app.current).text,'保留')
  await select(app,other.id)
  await app.request(app.current,'reconnect',{})
  assert.equal(created[0].project.id,other.id)
})

test('project lookup failure keeps the chosen document editable without creating a misplaced chat',async t=>{
  const {app,projects:[a],created}=setup(t)
  const path=join(a.path,'正文.md')
  writeFileSync(path,'已有正文')
  const projects=app.bridge.projects
  app.bridge.projects=async()=>{throw Error('offline')}
  const result=await app.command({action:'open',path})
  assert.equal(result.url,result.browserUrl)
  assert.equal(created.length,0)
  assert.equal(app.state(app.current).text,'已有正文')
  app.bridge.projects=projects
  await app.command({action:'open',path})
  assert.equal(created[0].project.id,a.id)
})

test('the selected project keeps draft folders across launches but working copies remain private',async t=>{
  const {app,projects,created,restart,home}=setup(t)
  const {id,name,path}=projects[1]
  assert.deepEqual(await app.command({action:'projects'}),{projects,defaultProject:null,recent:[]})
  assert.deepEqual((await select(app,id)).defaultProject,{id,name})
  await assert.rejects(select(app,randomUUID()))
  const next=await restart()
  assert.deepEqual(next.list().defaultProject,{id,name})
  const first=await next.command({action:'new'})
  const second=await next.command({action:'new'})
  assert.notEqual(first.docId,second.docId)
  assert.notEqual(created[0].cwd,created[1].cwd)
  for (const [i,doc] of [first,second].entries()) {
    assert.equal(created[i].project.id,id)
    assert.equal(created[i].project.path,path)
    assert.equal(created[i].cwd,next.views.get(doc.docId).doc.cwd)
    assert(created[i].instructions.includes(join(created[i].cwd,'current.md')))
    assert(!created[i].instructions.includes(doc.drafts[0].path))
    assert.equal(doc.draftsPath,join(path,'草稿箱'))
    assert.equal(dirname(doc.drafts[0].path),join(path,'草稿箱',doc.drafts[0].folder))
    assert.equal(dirname(created[i].cwd),join(home,'Sessions'))
  }
  assert.deepEqual(readdirSync(path),['草稿箱'])
  assert.deepEqual(readdirSync(join(home,'Drafts')),[])
  assert.equal(readdirSync(join(path,'草稿箱')).length,2)
  assert(!created[0].instructions.includes(created[1].cwd))
  const state=JSON.stringify(next.state(next.current))
  for (const value of [home,path,id]) assert(!state.includes(value))
})

test('reopening an offline draft uses the choice at creation, even if the default changed',async t=>{
  const {app,projects:[a,b],created,restart}=setup(t)
  await select(app,a.id)
  const create=app.bridge.create
  app.bridge.create=async()=>{ throw Error('离线') }
  const draft=await app.command({action:'new'})
  await select(app,b.id)
  app.bridge.create=create
  const next=await restart()
  await next.command({action:'open',docId:draft.docId})
  assert.equal(created[0].project.id,a.id)
  assert.equal(next.list().defaultProject.id,b.id)
})

test('invalid optional preference does not prevent independent editing',async t=>{
  const {home,restart}=setup(t)
  for (const invalid of ['{','{"id":123}']) {
    writeFileSync(join(home,'default-project.json'),invalid)
    const app=await restart()
    assert.equal(app.list().defaultProject,null)
    await app.command({action:'new'})
    assert.equal(app.state(app.current).text,'')
  }
})

test('changing or clearing the default leaves existing files and historical bindings alone',async t=>{
  const {app,projects:[a,b],created,verified,restart,root}=setup(t)
  await select(app,a.id)
  const draft=await app.command({action:'new'})
  const threadId=app.current.doc.data.current
  await select(app,b.id)
  const path=join(root,'已有.md')
  writeFileSync(path,'原文')
  await app.command({action:'open',path})
  assert.equal(created.at(-1).project?.id,undefined)
  await app.command({action:'new'})
  assert.equal(created.at(-1).project.id,b.id)
  assert.equal((await select(app)).defaultProject,null)
  const next=await restart()
  assert.equal(next.list().defaultProject,null)
  await next.command({action:'new'})
  assert.equal(created.at(-1).project?.id,undefined)
  await next.command({action:'open',docId:draft.docId})
  assert.equal(next.current.doc.data.current,threadId)
  await next.request(next.current,'session',{action:'new'})
  assert.equal(created.at(-1).project.id,a.id)
  assert.equal(created.at(-1).project.path,a.path)
  await next.request(next.current,'session',{action:'restore',threadId})
  assert.equal(verified.length,2)
  for (const call of verified) {
    assert.equal(call.threadId,threadId)
    assert.equal(call.project.id,a.id)
    assert.equal(call.project.path,a.path)
    assert.equal(call.cwd,created[0].cwd)
  }
})

test('new chats follow the active task across files and a restart, independently of the menu default',async t=>{
  const {app,projects:[a,b],created,restart}=setup(t)
  await select(app,a.id)
  const {docId}=await app.command({action:'new'})
  const v=app.current
  await app.request(v,'create',{documentId:docId,name:'正文.md'})
  await select(app,b.id)
  await app.request(v,'session',{action:'new'})
  assert.equal(created.at(-1).project.id,a.id)
  assert.notEqual(created.at(-1).cwd,created[0].cwd)
  assert.equal(created.at(-1).cwd,v.task.directoryFor(v.task.data.sessions[0]))
  assert.equal(dirname(created.at(-1).cwd),dirname(created[0].cwd))
  assert.equal(v.doc.name,'正文.md')
  const next=await restart()
  await next.command({action:'open',docId:v.doc.id})
  await next.request(next.current,'session',{action:'new'})
  assert.equal(created.at(-1).project.id,a.id)
  assert.equal(next.library.defaultProject.id,b.id)
  assert.deepEqual(readdirSync(a.path),['草稿箱'])
  assert.deepEqual(readdirSync(b.path),[])
})

test('a missing current project never sends a replacement chat to a namesake or the default',async t=>{
  const {app,projects,created}=setup(t)
  await select(app,projects[0].id)
  await app.command({action:'new'})
  const v=app.current
  const id=v.task.data.current
  projects.shift()
  await select(app,projects[0].id)
  await assert.rejects(app.request(v,'session',{action:'new'}),/找不到当前会话所属/)
  assert.equal(created.length,1)
  assert.equal(v.task.data.current,id)
  assert.equal(v.session.status,'connected')
})

test('an ungrouped session uses the newly selected default project without moving the document',async t=>{
  const {app,projects:[a],created}=setup(t)
  await app.command({action:'new'})
  const original=app.current.doc.path
  await select(app,a.id)
  await app.request(app.current,'session',{action:'new'})
  assert.equal(created.at(-1).project.id,a.id)
  assert.notEqual(created.at(-1).cwd,created[0].cwd)
  assert.equal(created.at(-1).cwd,app.current.task.directoryFor(app.current.task.data.sessions[0]))
  assert.equal(dirname(created.at(-1).cwd),dirname(created[0].cwd))
  assert.equal(app.current.doc.path,original)
})

for (const kind of ['ordinary','managed']) {
  for (const scenario of ['nested','exact','unmatched','neither']) {
    test(`folder switches use the destination while the session menu keeps its own project policy for ${kind} chats (${scenario})`,async t=>{
      const {app,projects,root,created}=setup(t)
      const [a,b]=projects
      const current=['nested','unmatched'].includes(scenario) ? a : undefined
      const fallback=scenario==='neither' ? undefined : b
      const destination={id:randomUUID(),name:'目标工程',path:join(b.path,'子工程')}
      projects.push(destination)
      const matched=['nested','exact'].includes(scenario)
      const folder=matched ? (scenario==='exact' ? destination.path : join(destination.path,'文稿','任务')) :
        join(root,'未归类','任务')
      mkdirSync(folder,{recursive:true})
      let sourceLookups=0
      if (kind==='ordinary') {
        const threadId=randomUUID()
        app.bridge.checkOrdinary=async id=>assert.equal(id,threadId)
        app.bridge.ordinaryProject=async id=>{sourceLookups++;assert.equal(id,threadId);return current}
        await openDraft(app,threadId)
      } else {
        if (current) await select(app,current.id)
        await app.command({action:'newDraft'})
      }
      if (fallback) await select(app,fallback.id)
      const source=app.current, original=source.task.data.current, path=source.doc.path
      writeFileSync(join(folder,'文稿.md'),'目标正文')
      const {confirmation}=await app.command({action:'bindFolder',docId:source.task.id,path:folder})
      const count=created.length
      await decideFolder(app,confirmation,'new')
      const target=app.current
      assert.equal(target.workspace.folder,folder)
      assert.equal(target.doc.name,'文稿.md')
      assert.equal(source.task.data.current,original)
      assert.equal(source.doc.path,path)
      assert.notEqual(target.task.cwd,source.task.cwd)
      assert.equal(created[count].cwd,target.task.cwd)
      assert.equal(sourceLookups,0)
      if (matched) {
        assert.deepEqual(created[count].project,destination)
        assert.equal(target.task.data.sessions[0].project.id,destination.id)
      } else {
        assert.equal('project' in created[count],false)
        assert.equal('project' in target.task.data.sessions[0],false)
      }
      // Issue the menu action from the original page while the new folder
      // is still the most recently presented view.
      await app.request(source,'session',{action:'new',documentId:source.doc.id})
      assert.equal(created[count+1].cwd,source.task.directoryFor(source.task.data.sessions[0]))
      assert.equal(created[count+1].cwd===source.task.cwd,kind==='ordinary')
      assert.notEqual(created[count+1].cwd,target.task.cwd)
      assert.equal(created.length,count+2)
      const expected=current ?? fallback
      assert.equal(created[count+1].project?.id,expected?.id)
      assert.equal(created[count+1].project?.path,expected?.path)
      assert.equal(app.library.defaultProject?.id,fallback?.id)
      assert.equal(source.doc.path,path)
    })
  }
}

test('an unreadable destination project list never substitutes the default or writes a file',async t=>{
  const {app,projects:[fallback],created,root}=setup(t)
  app.bridge.checkOrdinary=async()=>true
  await openDraft(app)
  await select(app,fallback.id)
  app.bridge.projects=async()=>{throw Error('offline')}
  const source=app.current, original=source.workspace.folder
  const path=join(root,'其他文件夹')
  mkdirSync(path)
  const {confirmation}=await app.command({action:'bindFolder',docId:source.task.id,path})
  await assert.rejects(decideFolder(app,confirmation,'new'),/无法读取本机 Codex 工程/)
  assert.equal(created.length,0)
  assert.deepEqual(readdirSync(path),[])
  assert.equal(app.library.folderOwners().has(path),false)
  assert.equal(app.current,source)
  assert.equal(source.workspace.folder,original)
})

test('switching documents during project lookup prevents creating a chat or an empty file',async t=>{
  const {app,projects:[a],created,root}=setup(t)
  const pending=Promise.withResolvers()
  app.bridge.checkOrdinary=async()=>true
  app.bridge.projects=()=>pending.promise
  await openDraft(app)
  const source=app.current, path=join(root,'新任务')
  mkdirSync(path)
  const {confirmation}=await app.command({action:'bindFolder',docId:source.task.id,path})
  const opening=decideFolder(app,confirmation,'new')
  await app.request(source,'create',{name:'新正文',documentId:source.doc.id})
  pending.resolve([a])
  await assert.rejects(opening,{status:409})
  assert.deepEqual(readdirSync(path),[])
  assert.equal(created.length,0)
  assert.equal(app.current.doc.name,'新正文.md')
})

test('a missing project keeps the draft editable and never silently substitutes a namesake',async t=>{
  const {app,projects,created,restart}=setup(t)
  await select(app,projects[0].id)
  projects.shift()
  const draft=await app.command({action:'new'})
  assert.equal(draft.url,draft.browserUrl)
  assert.equal(created.length,0)
  const v=app.current
  const state=app.state(v)
  assert.equal(state.session.status,'offline')
  await app.request(v,'save',{documentId:state.id,version:state.version,text:'离线编辑'})
  const next=await restart()
  await next.command({action:'open',docId:draft.docId})
  assert.equal(created.length,0)
  await select(next,projects[0].id)
  const result=await next.request(next.current,'reconnect',{})
  assert.equal(result.text,'离线编辑')
  assert.equal(result.session.status,'connected')
  assert.equal(created[0].project.id,projects[0].id)
})

test('clearing a selection does not require a functioning Codex project list',async t=>{
  const {app,projects,created}=setup(t)
  await select(app,projects[0].id)
  app.bridge.projects=async()=>{throw Error('offline')}
  await assert.rejects(app.command({action:'projects'}))
  assert.equal(app.list().defaultProject.id,projects[0].id)
  assert.equal((await select(app,null)).defaultProject,null)
  await app.command({action:'new'})
  assert.equal(created[0].project?.id,undefined)
})

test('legacy project preferences resolve the original ID before the first new draft from a chat',async t=>{
  const {home,projects:[a,b],restart,created}=setup(t)
  const pref=join(home,'default-project.json')
  writeFileSync(pref,JSON.stringify({id:b.id,name:b.name}))
  const app=await restart()
  app.bridge.checkOrdinary=async()=>true
  const threadId=randomUUID()
  const open=()=>app.fromThread({action:'open',threadId})
  await open()
  assert.equal(app.state(app.current).empty,true)
  assert.deepEqual(app.list().drafts,[])
  await app.request(app.current,'create',{documentId:app.current.doc.id,name:'未命名'})
  const original=app.current.doc.path
  assert.equal(original,join(b.path,'草稿箱','未命名','未命名.md'))
  assert.equal(JSON.parse(readFileSync(pref)).path,b.path)
  assert.deepEqual(readdirSync(a.path),[])
  await select(app,a.id)
  await open()
  assert.equal(app.current.doc.path,original)
  assert.equal(app.current.task.data.current,threadId)
  assert.equal(app.list().drafts.length,0)
  assert.equal(created.length,0)
})

test('switching the default changes the menu and Finder while old drafts and chat links stay put',async t=>{
  const {app,home,projects:[a,b],restart}=setup(t)
  const local=await app.command({action:'newDraft'})
  const localFile=local.drafts[0].path
  await select(app,a.id)
  assert.equal(app.list().drafts.length,0)
  assert.equal((await app.command({action:'showDrafts'})).draftsPath,join(a.path,'草稿箱'))
  assert.deepEqual(readdirSync(join(a.path,'草稿箱')),[])
  const draft=await app.command({action:'newDraft'})
  const file=draft.drafts[0].path, thread=app.current.task.data.current
  await app.request(app.current,'save',{documentId:draft.docId,version:app.state(app.current).version,text:'原稿'})
  await select(app,b.id)
  const next=await restart()
  const previous=await next.command({action:'open',path:file})
  assert.equal(new URL(previous.url).pathname,'/'+thread)
  assert.equal(previous.drafts.length,0)
  const other=await next.command({action:'new'})
  assert.equal(other.drafts[0].path,join(b.path,'草稿箱','未命名','未命名.md'))
  assert.equal(readFileSync(file,'utf8'),'原稿')
  assert.deepEqual(readdirSync(dirname(file)),['未命名.md'])
  assert.equal((await select(next,a.id)).drafts[0].path,file)
  assert.equal((await select(next,null)).drafts[0].path,localFile)
  assert.equal((await next.command({action:'showDrafts'})).draftsPath,join(home,'Drafts'))
})

test('project refresh picks up a moved root, then the saved path works without Codex',async t=>{
  const {app,projects:[a],root,restart}=setup(t)
  await select(app,a.id)
  const moved=join(root,'新位置')
  renameSync(a.path,moved)
  a.path=moved
  assert.equal((await app.command({action:'projects'})).draftsPath,join(moved,'草稿箱'))
  const next=await restart()
  next.bridge.projects=async()=>{throw Error('offline')}
  const draft=await next.command({action:'newDraft'})
  assert.equal(draft.drafts[0].path,join(moved,'草稿箱','未命名','未命名.md'))
  assert.equal(next.current.session.status,'offline')
})

test('unavailable or redirected draft directories never create files in another location',async t=>{
  const {app,projects:[a,b],home,created}=setup(t)
  await select(app,a.id)
  const path=join(a.path,'草稿箱')
  symlinkSync(b.path,path)
  assert.deepEqual(app.list().drafts,[])
  await assert.rejects(app.command({action:'newDraft'}),/草稿箱/)
  await assert.rejects(app.command({action:'showDrafts'}),/草稿箱/)
  unlinkSync(path)
  writeFileSync(path,'同名文件')
  await assert.rejects(app.command({action:'newDraft'}),/草稿箱/)
  assert.equal(readFileSync(path,'utf8'),'同名文件')
  renameSync(a.path,a.path+'.old')
  await assert.rejects(app.command({action:'newDraft'}),/草稿箱/)
  assert(!existsSync(a.path))
  assert.deepEqual(readdirSync(b.path),[])
  assert.deepEqual(readdirSync(join(home,'Drafts')),[])
  assert.deepEqual(created,[])
})
