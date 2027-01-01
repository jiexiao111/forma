import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readMessage, sendAgent } from './agent.mjs'
import { Failure, Library } from './library.mjs'
import { managedReferences } from './material-reader.mjs'

const home=process.env.FORMA_HOME || join(homedir(),'Library/Application Support/Forma')

function running() {
  try {
    const info=JSON.parse(readFileSync(join(home,'runtime.json'),'utf8'))
    if (!Number.isSafeInteger(info.pid) || info.pid<=1) return
    process.kill(info.pid,0)
    if (!info.agent) throw new Failure('请先更新并重启 Forma。')
    return info.agent
  } catch(e) {
    if (e.code!=='ENOENT' && e.code!=='ESRCH') throw e
  }
}

async function address(action) {
  let socket=running()
  if (socket) return socket
  const bundle=fileURLToPath(new URL('../../../',import.meta.url))
  if (action!=='open' || process.env.FORMA_HOME || !bundle.endsWith('/Forma.app/')) {
    throw new Failure('请先在当前会话中打开 Forma 工作台。')
  }
  execFileSync('/usr/bin/open',['-g',bundle,'--args','--background'])
  for (let i=0;i<100;i++) {
    await delay(100)
    socket=running()
    if (socket) return socket
  }
  throw new Failure('Forma 启动超时，请在菜单栏检查应用。')
}

async function main() {
  const [action,...args]=process.argv.slice(2)
  const threadId=process.env.CODEX_THREAD_ID
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(threadId??'')) {
    throw new Failure('请在本机 Codex 会话中调用 Forma。')
  }
  if (action==='pending' && args.length===1 && /^[a-f0-9]{16}$/.test(args[0])) {
    const read=()=>new Library(home,{initialize:false}).managedPending(threadId,args[0])
    const result=read()
    if (JSON.stringify(read())!==JSON.stringify(result)) throw new Failure('待审建议已变化，请重新读取。')
    return result
  }
  const namedOpen=action==='open' && args.length===1
  if (namedOpen && !args[0].trim()) throw new Failure('请指定要打开的文档名。')
  const namedDirectory=action==='documents' && args[0]==='--scope' && args.length===3
  if (action==='prepare' && !args.length) {
    const input=await readMessage(process.stdin)
    const result=managedReferences(home,{...input,action,threadId})
    if (!result) throw new Failure('请在已绑定任务文件夹的只读会话中准备送审。')
    return result
  }
  const namedMaterial=action==='material' && args[0]==='--scope' && args.length===3
  if (!['open','read','suggest','status','documents','batch','materials','material'].includes(action) ||
      (args.length && !namedOpen && !namedDirectory && !namedMaterial && !(action==='read' && args[0]==='--scope' && args.length>=3))) {
    throw new Failure('用法：forma open [文档名或任务相对路径] | status | pending VERSION | documents [--scope 任务标识 子目录] | read [--scope 任务标识 文件名…] | prepare | suggest | batch | materials | material [--scope 任务标识 素材名]')
  }
  const input=namedOpen ? {name:args[0]} :
    namedDirectory ? {scope:args[1],directory:args[2]} :
    namedMaterial ? {scope:args[1],name:args[2]} :
    ['suggest','batch','material'].includes(action) ? await readMessage(process.stdin) :
    args.length ? {scope:args[1],names:args.slice(2)} : {}
  // Neither the operation nor the calling conversation can come from content.
  const request={...input,action,threadId}
  const references=managedReferences(home,request)
  if (references) return references
  const socket=await address(action)
  const result=await sendAgent(socket,request)
  if (action!=='open') return result
  if (namedOpen && result.opening===false) throw new Failure('打开请求已取消，请核对当前文档。')
  for (let i=0;i<18;i++) {
    await delay(400)
    const status=await sendAgent(socket,{action:'status',threadId})
    if (namedOpen && (status.document!==result.document || status.directory!==result.directory)) {
      throw new Failure('工作台已切换文档，请核对当前选择。')
    }
    if (status.visible) return status
  }
  return {...result,visible:false}
}

try { console.log(JSON.stringify(await main())) }
catch(e) {
  if (e instanceof Failure) console.error(e.message)
  else if (['EACCES','EPERM'].includes(e.code)) console.error('当前环境未获准连接本机 Forma。')
  else console.error('无法连接本机 Forma，请检查应用是否已启动。')
  process.exitCode=1
}
