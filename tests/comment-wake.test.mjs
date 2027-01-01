import test from 'node:test'
import assert from 'node:assert/strict'
import {startQueuedComment} from '../service/comment-wake.mjs'

const batch={parent:'main',id:'q1',clientId:'submission',text:'本次评论',stillBound:()=>true}
const head={id:batch.id,clientUserMessageId:batch.clientId,input:[{type:'text',text:batch.text}]}

async function attempt({threadId='main',owner=true,attachedToThreadId=null,status='idle',
                        last='completed',queue=[head],stillBound=batch.stillBound}={}) {
  const started=[]
  await startQueuedComment(async (method,params)=>{
    if (method==='thread/loaded/list') return {data:owner?[threadId]:['elsewhere']}
    assert.equal(params.threadId,threadId)
    if (method==='thread/read') {
      assert.equal(params.includeTurns,false)
      return {thread:{id:threadId,status:{type:status},attachedToThreadId}}
    }
    if (method==='thread/turns/list') {
      assert.deepEqual(params,{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
      return {data:last?[{status:last}]:[]}
    }
    if (method==='thread/queue/list') {
      assert.equal(params.limit,1)
      return {data:queue.slice(0,1)}
    }
    assert.equal(method,'thread/queue/start')
    started.push(params)
  },{...batch,threadId,stillBound})
  return started
}

test('只唤醒已加载的空闲主聊或其侧聊，指定本次回执，不再发送正文',async ()=>{
  for (const [threadId,attachedToThreadId] of [['main',null],['side','main']]) {
    assert.deepEqual(await attempt({threadId,attachedToThreadId}),[{threadId,queuedSubmissionId:'q1'}])
  }
})

test('找不到持有会话的进程、切换绑定、暂停或忙碌时不启动',async ()=>{
  for (const options of [
    {owner:false},{threadId:'side',attachedToThreadId:'other'},{attachedToThreadId:'other'},
    {stillBound:()=>false},{status:'active'},{status:'notLoaded'},{status:'systemError'},
    {last:'interrupted'},{last:'inProgress'},{last:'failed'}
  ]) assert.deepEqual(await attempt(options),[])
})

test('队首是别人、已消费、编号不匹配或内容被编辑时不唤醒',async ()=>{
  for (const queue of [
    [],[{...head,id:'earlier'},head],[{...head,clientUserMessageId:'other'}],
    [{...head,input:[{type:'text',text:'改过'}]}],[{...head,input:[...head.input,{type:'image'}]}]
  ]) assert.deepEqual(await attempt({queue}),[])
})

test('唤醒请求失去回执时不重试，不恢复或抢占其他会话',async ()=>{
  let starts=0
  await assert.rejects(startQueuedComment(async method=>{
    if (method==='thread/loaded/list') return {data:['main']}
    if (method==='thread/read') return {thread:{id:'main',status:{type:'idle'},attachedToThreadId:null}}
    if (method==='thread/turns/list') return {data:[]}
    if (method==='thread/queue/list') return {data:[head]}
    assert.equal(method,'thread/queue/start')
    starts++
    throw Error('lost response')
  },{...batch,threadId:'main'}),/lost response/)
  assert.equal(starts,1)
})
