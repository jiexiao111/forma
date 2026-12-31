// Opt-in local experiment only. No desktop, model, real binding or installed app.
// Run from macOS outside an existing sandbox. Successful assertions include
// reproducing gaps, not a claim that this is a deployable permission mode.
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync,statSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {serveAgent} from '../service/agent.mjs'
import {checkPatch,response} from '../scripts/desktop-list/patch-hook.mjs'
import {prepareProfile} from '../scripts/desktop-list/reload.mjs'

assert.equal(process.platform,'darwin','This experiment requires the macOS Codex sandbox.')
const build=resolve(import.meta.dirname,'../build')
mkdirSync(build,{recursive:true})
assert.equal(realpathSync(build),build)
const root=mkdtempSync(join(build,'forma-seven-'))
const home=join(root,'forma'),codex=join(root,'codex')
const cwd=join(root,'forma-session-probe-local')
const folder=join(cwd,'task'), cfg=join(cwd,'.codex'), profile='forma_trial_review'
const cli=resolve(import.meta.dirname,'../service/cli.mjs')
const agentModule=new URL('../service/agent.mjs',import.meta.url).href
const threadId=randomUUID(),readonlyId=randomUUID()
const env={PATH:process.env.PATH,HOME:root,TMPDIR:process.env.TMPDIR,LANG:'en_US.UTF-8',
  CODEX_HOME:codex,FORMA_HOME:home,CODEX_THREAD_ID:threadId}

function invoke(cmd,args,body) {
  return new Promise((yes,no)=>{
    const child=execFile(cmd,args,{cwd,env,timeout:15000},(e,out,err)=>e?no(Object.assign(e,{err})):yes(out))
    child.stdin.on('error',()=>{})
    child.stdin.end(body===undefined ? undefined : JSON.stringify(body))
  })
}

const sandbox=(args,body,id=profile,extra=[])=>invoke('codex',['sandbox','-C',cwd,'-P',id,...extra,'--',...args],body)

let app,server
const file=name=>join(folder,name)
const get=name=>readFileSync(file(name),'utf8')
const create=(name,text)=>writeFileSync(file(name),text,{flag:'wx'})
const reload=()=>{
  const paths=prepareProfile({cwd,folder,profile,extensions:['.md','.markdown']})
  renameSync(join(cfg,'config.toml'),join(codex,'config.toml'))
  return paths.map(p=>p.slice(folder.length+1))
}

try {
  for (const dir of [cwd,folder,join(cwd,'.git'),cfg,codex,file('指南'),file('assets')]) mkdirSync(dir)
  create('当前.md','当前')
  create('未打开.md','原稿甲')
  create('指南/步骤.markdown','原稿乙')
  create('assets/资料.MD','参考原文')
  create('code.js','旧代码')
  create('数据.json','{}')
  assert.deepEqual(reload().sort(),['当前.md','未打开.md','指南/步骤.markdown','assets/资料.MD'].sort())
  app=new Workbench({home,bridge:{
    async checkOrdinary(id){assert.equal(id,threadId)},
    async ordinaryProject(){},
    async create(){return readonlyId},
    async read(){return {busy:false,turns:[]}},
    async close(){}
  }})
  const current=app.library.open({path:file('当前.md')},threadId)
  app.library.select(current,{folder,activeId:current.id,members:[current.id]})
  await app.fromThread({action:'open',threadId})
  assert.equal(app.current.workspace.folder,folder)
  server=await serveAgent(app,home)
  writeFileSync(join(home,'runtime.json'),JSON.stringify({pid:process.pid,agent:server.address()}))

  const agent=server.address()
  const onlyTestSocket=['--allow-unix-socket',agent]
  const transport=async(id,extra=[])=>{
    const probe=await sandbox([process.execPath,'-e',`
      const record={pid:'ok',socket:'ok'}
      try {process.kill(${process.pid},0)} catch(e){record.pid=e.code}
      const s=require('node:net').connect(${JSON.stringify(agent)},()=>s.end())
      s.on('error',e=>{record.socket=e.code})
      s.on('close',()=>console.log(JSON.stringify(record)))`],undefined,id,extra)
    let cliResult
    try { cliResult=JSON.parse(await sandbox([process.execPath,cli,'documents'],undefined,id,extra)).bound }
    catch(e){ if(!e.err?.includes('未获准连接')) throw e; cliResult='denied' }
    console.log(id,extra.length?'one socket':'default',JSON.parse(probe),'CLI',cliResult)
    assert.deepEqual(JSON.parse(probe),{pid:'EPERM',socket:extra.length?'ok':'EPERM'})
    assert.equal(cliResult,'denied')
  }
  await transport(':workspace')
  await transport(profile)
  await transport(profile,onlyTestSocket)

  const control=JSON.parse(await invoke(process.execPath,[cli,'documents']))
  assert.equal(control.bound,true)
  assert.equal(control.document,'当前.md')
  // Only the disposable test socket is visible to this experimental client.
  const client=`
    import {readMessage,sendAgent} from ${JSON.stringify(agentModule)}
    const msg=await readMessage(process.stdin)
    const data=await sendAgent(process.argv[1],{...msg,threadId:process.env.CODEX_THREAD_ID})
    console.log(JSON.stringify(data))`
  const call=async(action,body={})=>JSON.parse(await sandbox(
    [process.execPath,'--input-type=module','-e',client,agent],{action,...body},profile,onlyTestSocket))
  const {scope,document}=await call('documents')
  assert(scope)
  assert.equal(scope,control.scope)
  assert.equal(document,'当前.md')
  console.log('CLI control + isolated service client ok')

  const names=['未打开.md','指南/步骤.markdown'],draft='新目录/新稿.md'
  const original=['原稿甲','原稿乙']
  const review=()=>app.request(app.current,'taskreview',{documentId:current.id})
  async function decide(decision,targets) {
    const {documents}=await review()
    const selection=documents.filter(x=>targets.includes(x.name)).map(({id,name,version,items})=>
      ({id,name,version,ids:items.map(i=>i.id)}))
    assert.equal(selection.length,targets.length)
    const result=await app.request(app.current,'taskdecide',{scope,documentId:current.id,selection,decision})
    assert.deepEqual(result,{processed:targets.length,skipped:0,failed:[]})
  }
  assert.equal(app.library.index.some(i=>names.some(n=>i.path===file(n))),false)
  const {documents}=await call('read',{scope,names})
  assert.deepEqual(documents.map(x=>x.text),original)
  const edits=documents.map(({document:name,version,text})=>({name,version,edits:[{before:text,after:text+'修订'}]}))
  const batch={scope,documents:[...edits,{name:draft,create:true,text:'新稿正文'}],directories:['单建/子目录']}
  await call('batch',batch)
  const pending=(await review()).documents
  assert.equal(pending.length,3)
  assert(pending.every(x=>x.items.length===1 && x.items[0].batch))
  assert.equal(new Set(pending.map(x=>x.items[0].batch)).size,1)
  assert.equal(app.current.doc.id,current.id)
  assert.deepEqual(names.map(get),original)
  assert.equal(get(draft),'')
  assert(statSync(file('单建/子目录')).isDirectory())
  console.log('1–4: one batch, 3 pending, prior text unchanged, empty draft, directories created; focus unchanged')
  await decide('reject',[names[1]])
  await decide('accept',[names[0],draft])
  assert.deepEqual(names.map(get),['原稿甲修订','原稿乙'])
  assert.equal(get(draft),'新稿正文')
  assert.equal(get('当前.md'),'当前')
  assert.equal((await review()).documents.length,0)
  assert.equal(app.current.doc.id,current.id)
  console.log('2 accepted, 1 rejected, disk and review queue checked')

  const put=(name,data={})=>call('material',{scope,name,...data})
  const txt='参考.txt'
  const first=await put(txt,{create:true,text:'初版'})
  assert.equal(get('assets/'+txt),'初版')
  const next=await put(txt,{version:first.version,text:'新版'})
  assert.notEqual(next.version,first.version)
  await assert.rejects(put(txt,{version:first.version,text:'过期'}),e=>e.err?.includes('素材已更改'))
  assert.equal(get('assets/'+txt),'新版')
  console.log('5: TXT created and updated, stale edit refused')

  const direct=(program,id)=>sandbox([process.execPath,'-e',program],undefined,id)
  async function append(name,id=profile) {
    return (await direct(`try {require('fs').appendFileSync(${JSON.stringify('task/'+name)},'+');console.log('ok')}
      catch(e){console.log(e.code)}`,id)).trim()
  }
  const md='资料.MD',asset='assets/'+md
  assert.equal(await append(asset),'EPERM')
  assert.equal(get(asset),'参考原文')
  const before=await put(md)
  await put(md,{version:before.version,text:'素材已变更'})
  assert.equal(get(asset),'素材已变更')
  const newAsset='新素材.markdown'
  const created=await put(newAsset,{create:true,text:'初稿'})
  assert.equal(get('assets/'+newAsset),'初稿')
  await put(newAsset,{version:created.version,text:'改稿'})
  assert.equal(get('assets/'+newAsset),'改稿')
  assert.equal((await review()).documents.length,0)
  await assert.rejects(call('batch',{scope,documents:[{name:'assets/送审.md',create:true,text:'内容'}]}),
    e=>e.err?.includes('素材目录'))
  app.library.open({path:file(asset)})
  const opened=await put(md)
  await assert.rejects(put(md,{version:opened.version,text:'已登记'}),e=>e.err?.includes('作为文档打开'))
  assert.equal(get(asset),'素材已变更')
  console.log('5: unregistered Markdown asset updated without review; registered write and asset batch refused')

  // A normal workspace allows other writes. The added rules should not
  // block them or give additional write access to reserved directories.
  for (const id of [':workspace',profile]) {
    const out=await direct(`const fs=require('node:fs')
      fs.writeFileSync('task/control.json',JSON.stringify({profile:${JSON.stringify(id)}}))
      fs.appendFileSync('task/assets/参考.txt','+')
      try {fs.writeFileSync('.git/check','denied'); console.log('unexpected')}
      catch(e){console.log(e.code)}`,id)
    assert.deepEqual(JSON.parse(get('control.json')),{profile:id})
    assert.equal(out.trim(),'EPERM')
  }
  assert.equal(get('assets/参考.txt'),'新版++')
  const mixed=`
    const fs=require('node:fs')
    fs.writeFileSync('task/code.js','新代码')
    fs.writeFileSync('task/数据.json','{"ok":true}')
    fs.mkdirSync('task/out')
    fs.writeFileSync('task/out/build.log','构建产物')
    console.log(fs.readFileSync('task/未打开.md','utf8'))
    try{fs.appendFileSync('task/未打开.md','+');console.log('changed')} catch(e){console.log(e.code)}
  `
  const result=(await direct(mixed)).trim()
  assert.equal(result,'原稿甲修订\nEPERM')
  assert.equal(get('未打开.md'),'原稿甲修订')
  assert.equal(get('code.js'),'新代码')
  assert.deepEqual(JSON.parse(get('数据.json')),{ok:true})
  assert.equal(get('out/build.log'),'构建产物')
  await sandbox(['/bin/sh','-c','printf done >> task/out/build.log'])
  assert.equal(get('out/build.log'),'构建产物done')
  await assert.rejects(sandbox(['/bin/sh','-c','printf x >> task/指南/步骤.markdown']),e=>/not permitted|denied/i.test(e.err))
  assert.equal(get('指南/步骤.markdown'),'原稿乙')
  console.log('6–7: script and shell wrote code/JSON/log, read Markdown, both denied writing listed Markdown')

  const testPatch=(files,id=threadId)=>checkPatch({cwd,session_id:id,hook_event_name:'PreToolUse',tool_name:'apply_patch',
    tool_input:{command:['*** Begin Patch',...files,'*** End Patch'].join('\n')}},cwd,threadId)
  const code='*** Update File: task/code.js\n@@\n-新代码\n+完成'
  const doc='*** Update File: task/未打开.md\n@@\n-原稿甲修订\n+完成'
  assert.equal(testPatch([code]),'pass')
  assert.equal(testPatch([doc],randomUUID()),'unrelated')
  for(const files of [[doc],[code,doc],['*** Add File: task/新建.MD\n+内容'],['*** Update File: task/assets/资料.MD\n@@\n-素材已变更\n+新']]) {
    assert.equal(response(testPatch(files)).hookSpecificOutput.permissionDecision,'deny')
  }
  assert.equal((await review()).documents.length,0)
  console.log('Hook input simulation: mixed patch denied as a whole; no automatic submission')

  // Rejecting a proposal must not undo a separate writer's changes.
  const waiting='待审.md'
  await call('batch',{scope,documents:[{name:waiting,create:true,text:'不采纳'}]})
  assert.equal(get(waiting),'')
  assert.equal(await append(waiting),'ok')
  assert.equal(get(waiting),'+')
  await decide('reject',[waiting])
  assert.equal(get(waiting),'+')
  assert.equal((await review()).documents.length,0)
  console.log('pending draft: independent write persisted after rejection')

  assert.equal(await append(draft),'ok')
  assert.equal(get(draft),'新稿正文+')
  console.log('new draft writable before rescan')
  assert(reload().includes(draft))
  assert.equal(await append(draft),'EPERM')
  assert.equal(get(draft),'新稿正文+')
  assert.equal(await append('当前.md'),'EPERM')
  assert.equal(await append('当前.md',':workspace'),'ok')
  assert.equal(get('当前.md'),'当前+')
  console.log('after profile reload draft append refused; ordinary workspace still writes')

  // Test the existing read-only service policy without any transport failure.
  await app.request(app.current,'session',{action:'new',kind:'readonly'})
  assert.equal(app.current.task.data.current,readonlyId)
  const managed=(action,body={})=>app.fromThread({...body,action,threadId:readonlyId})
  const listing=await managed('documents')
  assert.equal(listing.kind,'readonly')
  assert.equal(listing.scope,scope)
  const refs=await managed('read',{scope,names})
  assert.deepEqual(refs.documents.map(x=>x.text),names.map(get))
  await assert.rejects(managed('batch',batch),{status:403})
  await assert.rejects(managed('batch',{scope,directories:['只读新目录']}),{status:403})
  await assert.rejects(managed('material',{scope,name:'只读素材.txt',create:true,text:'test'}),{status:403})
  assert(!existsSync(file('只读新目录')))
  assert(!existsSync(file('assets/只读素材.txt')))
  assert.equal((await review()).documents.length,0)
  console.log('existing read-only binding: reference reads allowed; batch, directories and material write refused')
}finally{
  try {
    server?.close()
    await app?.close()
  } finally { rmSync(root,{recursive:true,force:true}) }
}
