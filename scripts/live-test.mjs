// One private directory per run. Never accept a path or PID to delete/kill
// from test code. Services run in this process and close before reclamation.
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join,basename} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomUUID,createHash} from 'node:crypto'
import {atomicWrite} from '../service/library.mjs'
import {Workbench} from '../service/workbench.mjs'
import {CodexBridge} from '../service/codex.mjs'
import {serve} from '../service/http.mjs'
import {ordinaryRegistration,ordinaryTestMain,removeProject,sideRegistration,withClient} from './live-project.mjs'

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
function scope() {
  const tree=fs.realpathSync.native(process.cwd())
  const {dev,ino}=fs.statSync(tree,{bigint:true})
  const owner=createHash('sha256').update(JSON.stringify([tree,String(dev),String(ino)])).digest('hex')
  const base=join(fs.realpathSync.native(tmpdir()),'forma-live-'+owner)
  return {base,owner}
}

function check(path,dir=true) {
  const stat=fs.lstatSync(path,{bigint:true})
  if (!(dir ? stat.isDirectory() : stat.isFile() && stat.nlink===1n) ||
      fs.realpathSync.native(path)!==path || stat.uid!==BigInt(process.getuid()) || stat.mode&0o077n) {
    throw Error('测试目录或登记文件归属异常。')
  }
  return String(stat.ino)
}

function paths(base,id) {
  if (!uuid.test(id)) throw Error('无效的测试编号。')
  const root=join(base,id)
  return {root,file:join(base,id+'.json'),roots:[join(root,'A'),join(root,'B')]}
}

async function cleanup({base,owner},id,own=false) {
  const {root,file,roots}=paths(base,id)
  check(base)
  check(file,false)
  const record=JSON.parse(fs.readFileSync(file,'utf8'))
  if (record.owner!==owner || record.id!==id || !Number.isSafeInteger(record.pid) || record.pid<=0 ||
      check(root)!==record.ino) throw Error('登记与测试目录不符。')
  if (!own) {
    try { process.kill(record.pid,0); throw Error('测试进程仍在运行。') }
    catch (error) { if (error.code!=='ESRCH') throw error }
  }
  if (!Array.isArray(record.threads) || !record.threads.every(t=>uuid.test(t.id) &&
      (t.kind!==undefined ? ordinaryTestMain(t,roots) :
       t.parent!==undefined && uuid.test(t.parent) && t.source==='user' ||
       t.source?.startsWith('forma-doc:') && uuid.test(t.source.slice(10)))) ||
      (record.project!==null && !uuid.test(record.project)) ||
      (!record.project && record.threads.length)) throw Error('测试资源登记不完整。')
  if (record.creating) throw Error('创建结果未确认，请核对临时工程。')
  if (record.project) {
    for (const dir of roots) check(dir)
    await withClient(base,client=>removeProject(client,{
      id:record.project,token:id,name:'Forma Test '+id,roots,threads:record.threads
    }))
    record.project=null
    record.threads=[]
    atomicWrite(file,JSON.stringify(record))
  }
  if (check(root)!==record.ino) throw Error('测试目录已被替换。')
  fs.rmSync(root,{recursive:true})
  fs.unlinkSync(file)
  // rmdir never removes a concurrent run's files.
  try { fs.rmdirSync(base) }
  catch (error) { if (!['ENOTEMPTY','ENOENT'].includes(error.code)) throw error }
  console.log('已清理 Forma 临时测试',id)
}

export async function cleanupWorktree() {
  const context=scope()
  if (!fs.existsSync(context.base)) return
  check(context.base)
  const errors=[]
  const entries=new Set(fs.readdirSync(context.base))
  for (const name of entries) {
    if (!name.endsWith('.json')) {
      if (!entries.has(name+'.json')) errors.push(Error('未登记的测试资源，请核对 '+name))
      continue
    }
    try { await cleanup(context,name.slice(0,-5)) }
    catch (error) { errors.push(error) }
  }
  if (errors.length) throw new AggregateError(errors,'保留未核实的测试资源 '+context.base)
}

// Snapshot the approved project before awaiting thread creation. A test
// callback can retain and change its options while the request is in flight.
export function ordinaryTestProject(enabled,projectId,roots,options) {
  const {project,cwd}=options
  if (enabled!==true || !projectId || project?.id!==projectId ||
      !roots.includes(cwd) || project.path!==cwd) {
    throw Error('仅可在明确启用的临时工程根目录内创建普通会话。')
  }
  return {id:projectId,path:cwd}
}

export async function withLiveTest(run,{codex=false,ordinary=false}={}) {
  const context=scope(), {base,owner}=context
  fs.mkdirSync(base,{mode:0o700,recursive:true})
  check(base)
  const id=randomUUID(), {root,file,roots}=paths(base,id)
  try { fs.mkdirSync(root,{mode:0o700}) }
  catch (error) {
    if (error.code!=='ENOENT') throw error
    fs.mkdirSync(base,{recursive:true,mode:0o700})
    check(base)
    fs.mkdirSync(root,{mode:0o700})
  }
  const record={owner,id,ino:check(root),pid:process.pid,threads:[],project:null}
  const save=()=>atomicWrite(file,JSON.stringify(record))
  save()
  let app,server
  async function stopService() {
    if (server) await new Promise(done=>{server.close(done);server.closeAllConnections()})
    server=undefined
    await app?.close()
    app=undefined
  }
  try {
    for (const dir of roots) fs.mkdirSync(dir,{mode:0o700})
    const home=join(root,'profile')
    const bridge=new CodexBridge()
    let project
    if (codex) {
      record.creating=true
      save()
      await withClient(root,async client=>{
        const result=await client.call('project/create',{name:'Forma Test '+id,metadata:{formaTest:id},
          roots:roots.map(path=>({path})),idempotencyKey:id})
        if (!uuid.test(result.project.id)) throw Error('测试工程创建结果异常。')
        record.project=result.project.id
        record.creating=false
        save()
        project={id:record.project,path:roots[0]}
      })
    }
    const create=bridge.create.bind(bridge)
    bridge.create=async options=>{
      if (record.creating) throw Error('上次创建结果未确认。')
      if (options.kind==='ordinary') {
        const target=ordinaryTestProject(ordinary,record.project,roots,options)
        record.creating=true
        save()
        const threadId=await create({...options,project:target})
        if (!uuid.test(threadId) || record.threads.some(t=>t.id===threadId)) throw Error('临时会话编号异常。')
        const entry=await ordinaryRegistration(await bridge.commentClient(),target,threadId)
        record.threads.push(entry)
        record.creating=false
        save()
        return threadId
      }
      if (!project || options.project?.id!==record.project || !roots.includes(options.project.path) ||
          !uuid.test(basename(options.cwd)) ||
          options.cwd!==join(home,'Sessions',basename(options.cwd))) throw Error('仅可创建临时工程内的只读会话。')
      const threadId=await create(options)
      record.threads.push({id:threadId,source:'forma-doc:'+basename(options.cwd)})
      save()
      return threadId
    }
    // Only the ID explicitly observed from this test's native Side chat action.
    async function registerSide(parent,id) {
      if (!project || ![parent,id].every(s=>typeof s==='string' && uuid.test(s))) throw Error('测试侧聊编号异常。')
      const client=await bridge.commentClient()
      const entry=await sideRegistration(client,record.project,roots,record.threads,parent,id)
      if (record.threads.some(t=>t.id===id)) throw Error('测试侧聊已登记。')
      record.threads.push(entry)
      save()
      return id
    }
    const events=[]
    app=new Workbench({home,bridge,notify:event=>events.push(event)})
    server=await serve(app)
    return await run({root,home,roots:[...roots],app,events,project,registerSide,stopService})
  } finally {
    await stopService()
    await cleanup(context,id,true)
  }
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  if (process.argv[2]!=='--cleanup') throw Error('用法 node scripts/live-test.mjs --cleanup')
  await cleanupWorktree()
}
