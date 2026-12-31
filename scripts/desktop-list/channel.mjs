import {randomUUID} from 'node:crypto'
import {basename,dirname} from 'node:path'
import {lstatSync,readdirSync,realpathSync,unlinkSync} from 'node:fs'
import {connectMailbox,limit,publish,readPacket} from './mailbox.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {agentScope} from '../../service/agent-documents.mjs'
import {readMessage} from '../../service/agent.mjs'

const trial=/^forma-session-probe-[a-zA-Z0-9]+$/
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const keys=(value,fields)=>value && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).every(key=>fields.includes(key))

export function reviewGateway({app,threadId,folder,scope,verify,view=app.current}) {
  if (!trial.test(basename(dirname(folder))) || !/^task(?:-[AB])?$/.test(basename(folder)) ||
      realpathSync(folder)!==folder || !uuid.test(threadId) || !scope) throw Error('需要独立的临时任务。')
  const valid=()=>view && app.views.get(view.task.id)===view && view.task.data.current===threadId &&
    view.workspace.folder===folder && agentScope(view.workspace)===scope && verify()===true
  return async request=>{
    if (request?.threadId!==threadId || !valid()) throw Error('无法核对实验会话或任务。')
    const {action,names,documents}=request
    const fields=['action','threadId']
    if (action==='documents' && keys(request,fields)) {
      const result=await app.fromThread({action,threadId})
      if (result.scope!==scope || !valid()) throw Error('任务已变化。')
      return result
    }
    if (request.scope!==scope) throw Error('请重新核对任务。')
    if (action==='read' && keys(request,[...fields,'scope','names']) && Array.isArray(names)) {
      return app.fromThread({action,threadId,scope,names})
    }
    if (action!=='batch' || !keys(request,[...fields,'scope','documents']) ||
        !Array.isArray(documents) || !documents.length || documents.some(doc=>
          doc?.create===true ? !keys(doc,['name','create','text']) || typeof doc.text!=='string' || !doc.text.trim() :
          !keys(doc,['name','version','edits']) || !Array.isArray(doc.edits) || !doc.edits.length)) {
      throw Error('仅支持文档列表、读取和提交非空改稿。')
    }
    return app.fromThread({action,threadId,scope,documents})
  }
}

// One consumer per disposable workspace. Only claim complete requests.
// Never replay a batch automatically after a timeout or lost receipt.
export async function receiveReviews({requests,respond,epoch},gateway,signal) {
  const seen=new Set()
  while (!signal.aborted) {
    for (const name of readdirSync(requests('.'))) {
      if (signal.aborted) break
      const id=name.slice(0,-4)
      if (!name.endsWith('.req') || !uuid.test(id) || seen.has(id)) continue
      seen.add(id)
      let reply
      try {
        const {expires,request,epoch:ticket,id:packetId}=readPacket(requests(name))
        if (epoch!==ticket || packetId!==id || !Number.isSafeInteger(expires) || expires<=Date.now() ||
            expires>Date.now()+30000) throw Error('请求已过期或重复。')
        reply={id,result:await gateway(request)}
      } catch(error) {
        reply={id,error:error.status ? error.message : '拒绝处理，请检查连接、任务或请求内容。'}
      }
      if (Buffer.byteLength(JSON.stringify({...reply,epoch}))>limit) reply={id,error:'回执过大，请分批读取。'}
      respond(id+'.res',{...reply,epoch})
    }
    await delay(40)
  }
}

export async function submitReview({requests,replies,epoch},request,timeout=15000) {
  const id=randomUUID(),expires=Date.now()+timeout
  const name=id+'.req'
  publish(requests,name,{id,epoch,expires,request})
  try {
    while (Date.now()<expires) {
      const path=replies(id+'.res')
      if (lstatSync(path,{throwIfNoEntry:false})) {
        const reply=readPacket(path)
        if (reply.epoch!==epoch || reply.id!==id || !reply.result) throw Error(reply.error || '无法核对回执。')
        return reply.result
      }
      await delay(40)
    }
    throw Error('没有收到回执，请先核对待审记录，不要重复送审。')
  } finally {
    // The host never unlinks anything inside a client-writable inbox.
    try { unlinkSync(requests(name)) } catch { /* endpoint already closed */ }
  }
}

if (import.meta.main) {
  try {
    const [action,scope,...names]=process.argv.slice(2)
    const threadId=process.env.CODEX_THREAD_ID
    if (!uuid.test(threadId) || !['documents','read','batch'].includes(action)) throw Error('需要实验会话。')
    const body=action==='read'?{scope,names}:action==='batch'?await readMessage(process.stdin):{}
    const result=await submitReview(connectMailbox(process.cwd(),threadId),{...body,threadId,action})
    console.log(JSON.stringify(result))
  } catch(e) {
    console.error(e.code?'无法连接此会话的实验收稿服务，请核对身份和启动状态。':e.message)
    process.exitCode=1
  }
}
