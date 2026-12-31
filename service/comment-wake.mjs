import {realpath, stat} from 'node:fs/promises'
import {request} from 'node:http'
import {dirname, isAbsolute, join} from 'node:path'

// The desktop's private stdio reader cannot start turns on behalf of a different
// writer. Only use an already running, user-owned local Codex control endpoint.
async function controlPath(home) {
  if (!isAbsolute(home)) return
  const path=await realpath(join(home,'app-server-control','app-server-control.sock'))
  const [parent,file]=await Promise.all([stat(dirname(path)),stat(path)])
  const uid=process.getuid()
  if (parent.uid===uid && !(parent.mode & 0o022) && file.uid===uid && file.isSocket()) return path
}

// Node handles the WebSocket handshake and framing. Only the HTTP upgrade
// travels through this dispatcher, over Unix with no TCP endpoint or proxy.
function controlSocket(socketPath,signal) {
  const dispatcher={
    dispatch({headers},handler) {
      const req=request({socketPath,agent:false,signal,headers:{
        ...headers,host:'localhost',connection:'Upgrade',upgrade:'websocket'
      }})
      req.on('error',error=>handler.onError(error))
      req.on('response',response=>{
        response.destroy()
        handler.onError(new Error('No control socket'))
      })
      req.on('upgrade',(response,socket,head)=>{
        if (signal.aborted) return socket.destroy()
        if (head.length) socket.unshift(head)
        signal.addEventListener('abort',()=>socket.destroy(),{once:true})
        handler.onUpgrade(response.statusCode,response.rawHeaders.map(s=>Buffer.from(s)),socket)
      })
      req.end()
      return true
    }
  }
  return new WebSocket('ws://localhost:0/',{dispatcher})
}

// One short-lived connection, one outstanding request. Unrelated notifications
// and server requests (including approvals) never count as a reply.
async function withControl(path,run) {
  const controller=new AbortController()
  const socket=controlSocket(path,controller.signal)
  const timer=setTimeout(()=>controller.abort(),800)
  let id=0, rejectCurrent, resolveCurrent
  const stop=()=>rejectCurrent?.(new Error('Codex control unavailable'))
  controller.signal.onabort=socket.onerror=socket.onclose=stop
  socket.onmessage=({data})=>{
    let msg
    try { msg=JSON.parse(data) } catch { return stop() }
    if (msg?.method || msg?.id!==id) return
    if (msg.error) stop()
    else resolveCurrent?.(msg.result)
  }
  const call=(method,params)=>new Promise((resolve,reject)=>{
    if (controller.signal.aborted || socket.readyState!==1) return reject(new Error('Closed'))
    resolveCurrent=resolve
    rejectCurrent=reject
    socket.send(JSON.stringify({id:++id,method,params}))
  })
  try {
    await new Promise((resolve,reject)=>{ socket.onopen=resolve; rejectCurrent=reject })
    await call('initialize',{clientInfo:{name:'forma',version:'0.2.5'},capabilities:{experimentalApi:true}})
    socket.send(JSON.stringify({method:'initialized'}))
    return await run(call)
  } finally {
    clearTimeout(timer)
    socket.close()
    controller.abort()
  }
}

export async function wakeComment(home,batch) {
  const path=await controlPath(home)
  if (!path || !batch.stillBound()) return
  return withControl(path,call=>startQueuedComment(call,batch))
}

export async function startQueuedComment(call,{threadId,parent,id,clientId,text,stillBound}) {
  const loaded=await call('thread/loaded/list',{})
  if (!loaded.data.includes(threadId)) return
  const {thread}=await call('thread/read',{threadId,includeTurns:false})
  if (thread.id!==threadId || thread.status?.type!=='idle' ||
      thread.attachedToThreadId!==(parent===threadId ? null : parent)) return
  // An interrupted thread can report idle while its queue is paused.
  const recent=await call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
  if (recent.data.length && recent.data[0].status!=='completed') return
  const [head]=(await call('thread/queue/list',{threadId,limit:1})).data
  if (!id || head?.id!==id || head.clientUserMessageId!==clientId || head.input?.length!==1 ||
      head.input[0].type!=='text' || head.input[0].text!==text || !stillBound()) return
  // Never start an unspecified item: a normal drain may already have taken ours.
  await call('thread/queue/start',{threadId,queuedSubmissionId:id})
}
