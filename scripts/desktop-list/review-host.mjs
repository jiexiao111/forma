// Host half of the disposable desktop experiment. No installed service, GUI,
// acceptance, or changes to existing user profiles.
import {lstatSync,mkdtempSync,readFileSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {basename,join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {CodexBridge} from '../../service/codex.mjs'
import {CodexRPC,codexPath} from '../../service/codex-rpc.mjs'
import {Workbench} from '../../service/workbench.mjs'
import {desktopList} from './reload.mjs'
import {receiveReviews,reviewGateway} from './channel.mjs'
import {openMailbox,serviceParent} from './mailbox.mjs'
import {startProtected,trustedHook} from './startup.mjs'
import {checkTrialHook} from './preload.mjs'
import {readTurn} from './turn.mjs'

// Start waiting before the first desktop message. Only the first actual
// turn may unlock collection. A later successful turn cannot mask a failure.
export async function awaitFirstProbe(options,signal,{timeoutMs=120000,intervalMs=150}={}) {
  const {home,cwd,threadId}=options
  const deadline=performance.now()+timeoutMs
  const trace=join(cwd,'.codex','trial-events.jsonl')
  let observed
  while (performance.now()<deadline) {
    signal.throwIfAborted()
    const stat=lstatSync(trace,{throwIfNoEntry:false})
    if (stat) {
      if (!stat.isFile() || stat.nlink!==1 || stat.size>65536) throw Error('无法确认 Hook 记录。')
      const traceText=readFileSync(trace,'utf8')
      const records=traceText.slice(0,traceText.lastIndexOf('\n')+1).split('\n').filter(Boolean).map(line=>JSON.parse(line))
      // The event, rollout and saved settings need not flush in that order.
      // Pin the first observed turn. Never send a message or change policy here.
      let first
      try { first=readTurn(home,threadId,{first:true}) } catch { /* no complete snapshot */ }
      if (first && records.some(r=>r.turn===first.id && r.tool==='apply_patch' && r.result==='review')) {
        if (observed && first.id!==observed) throw Error('首轮编号已变化。')
        observed=first.id
        let monitor
        try { monitor=desktopList(options) } catch { /* desktop may still be loading its roots */ }
        if (monitor && monitor.refresh()===first.id) return monitor
      }
    }
    await delay(intervalMs,undefined,{signal})
  }
  throw Error('未确认首轮清单与 Hook 拦截，实验收稿未启动。')
}

export async function hostReview({cwd,threadId,projectId,profile,signal,onReady,onBatch,pair,sharedApp,onRequest}) {
  if (realpathSync(cwd)!==cwd || !/^forma-session-probe-[a-zA-Z0-9]+$/.test(basename(cwd)) ||
      !threadId || !projectId || !signal) throw Error('仅支持独立的临时实验会话。')
  const task=pair?'task-'+pair.key:'task'
  if (!/^task(?:-[AB])?$/.test(task)) throw Error('实验任务不匹配。')
  const folder=join(cwd,task),current=join(folder,'当前.md')
  const stat=lstatSync(current)
  if (!stat.isFile() || stat.nlink!==1 || realpathSync(current)!==current) throw Error('请核对临时样例。')
  const codexHome=join(homedir(),'.codex')
  if (process.env.CODEX_HOME && process.env.CODEX_HOME!==codexHome) throw Error('只支持本机测试会话。')
  const options={cwd,folder,threadId,projectId,profile,pair,extensions:['.md','.markdown'],home:codexHome}
  const monitor=await awaitFirstProbe(options,signal)
  const rpc=new CodexRPC(codexPath(),cwd,true)
  let entry
  try {
    await rpc.ready
    entry=await trustedHook(rpc,cwd)
  } finally { await rpc.close() }
  function bound() {
    const single=checkTrialHook(entry)
    const binding=JSON.parse(readFileSync(pair?join(cwd,'.codex','trial-'+threadId+'.json'):single,'utf8'))
    return binding.threadId===threadId && binding.enabled===true && (!pair || binding.task===task)
  }
  function verify() {
    return bound() && monitor.refresh()===readTurn(codexHome,threadId,{active:true}).id
  }
  if (!bound() || !monitor.refresh()) throw Error('请核对临时会话的清单和 Hook 关联。')
  const home=sharedApp?.library.home??mkdtempSync(join(serviceParent(cwd),'.forma-review-test-'))
  if (sharedApp && (!pair || !home.startsWith(join(serviceParent(cwd),'.forma-review-test-')) ||
      realpathSync(home)!==home)) throw Error('仅共享隔离实验数据。')
  const app=sharedApp??new Workbench({home,bridge:new CodexBridge()})
  let mailbox
  try {
    const doc=app.library.open({path:current},threadId)
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
    await app.fromThread({action:'open',threadId})
    const {scope,kind}=await app.fromThread({action:'documents',threadId})
    if (!scope || kind!=='ordinary') throw Error('仅支持指定测试工程的普通会话接口。')
    const view=app.views.get(doc.id)
    const gateway=reviewGateway({app,threadId,folder,scope,verify,view})
    mailbox=openMailbox(monitor.identity,codexHome)
    onReady?.({app,home,scope,view,monitor})
    await receiveReviews(mailbox,async request=>{
      const start=performance.now()
      const result=await gateway(request)
      if (request.action==='batch') {
        // A successful submission is durable even when rescanning fails.
        // Do not turn this into a retryable submission error.
        if (result.documents.some(d=>d.created)) {
          try { result.protection=monitor.refresh()?'verified':'next-turn' }
          catch { result.protection='unverified' }
        }
        onBatch?.(result)
      }
      onRequest?.({action:request.action,start,end:performance.now()})
      return result
    },signal)
  } finally {
    try { mailbox?.close() } finally { if (!sharedApp) await app.close() }
  }
}

if (import.meta.main) {
  const [root,target,projectId,profile]=process.argv.slice(2)
  const cwd=resolve(root)
  serviceParent(cwd)
  const abort=new AbortController()
  process.once('SIGINT',()=>abort.abort())
  process.once('SIGTERM',()=>abort.abort())
  let threadId=target
  if (target==='--new') {
    const created=await startProtected({cwd,projectId,profile,folder:join(cwd,'task'),
      extensions:['.md','.markdown'],home:join(homedir(),'.codex')},
      {onCreated:id=>console.log('新建临时会话，尚未验证保护',id)})
    threadId=created.threadId
    console.log('已核对保存的清单，等待桌面首轮核验',created.paths.length)
  }
  await hostReview({cwd,threadId,projectId,profile,signal:abort.signal,
    onReady:({home})=>console.log('实验已就绪，独立数据目录',home),
    onBatch:result=>console.log('收到待审建议',result.documents.map(d=>[d.document,d.added]),result.protection)})
}
