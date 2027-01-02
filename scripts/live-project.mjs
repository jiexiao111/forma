// Only metadata belonging to the registered project is queried. The local
// indexes cover attached/empty chats and desktop-only project assignments.
import {homedir} from 'node:os'
import {join} from 'node:path'
import {CodexRPC,codexPath} from '../service/codex-rpc.mjs'

const kinds=['cli','vscode','appServer','exec','unknown','subAgent','subAgentReview',
  'subAgentCompact','subAgentThreadSpawn','subAgentOther']

export async function withClient(cwd,action) {
  const client=new CodexRPC(codexPath(),cwd,true)
  try {
    await client.ready
    return await action(client)
  } finally { await client.close() }
}

function indexedMembers(projectId) {
  const {DatabaseSync}=process.getBuiltinModule('node:sqlite')
  const home=process.env.CODEX_HOME || join(homedir(),'.codex')
  function rows(file,sql) {
    const db=new DatabaseSync(join(home,file),{readOnly:true})
    try { return db.prepare(sql).all(projectId) }
    finally { db.close() }
  }
  return [...rows('state_5.sqlite','SELECT id,archived,cwd,thread_source AS source FROM threads WHERE project_id=?'),
    ...rows('.codex-global-state.sqlite',`SELECT member.key AS id FROM settings, json_each(settings.value) member
      WHERE scope='global' AND settings.key='thread-project-assignments'
        AND member.value->>'projectId'=?`)]
}

// Empty chats can be absent from lists. Check the actual attachment,
// source and project, never a name or a newly discovered project member.
function checkThread(thread,projectId,roots,{id,source,parent,cwd}) {
  if (thread?.id!==id || (thread.threadSource ?? null)!==source || thread.projectId!==projectId ||
      !roots.includes(thread.cwd) || cwd!==undefined && thread.cwd!==cwd ||
      thread.ephemeral!==false || (thread.attachedToThreadId ?? undefined)!==parent ||
      thread.parentThreadId || thread.source?.subAgent!==undefined ||
      (parent ? (source==='user' || thread.forkedFromId) && thread.forkedFromId!==parent : thread.forkedFromId)) {
    throw Error('会话归属已变化。')
  }
  return thread
}

async function testThread(client,projectId,roots,entry) {
  const {thread}=await client.call('thread/read',{threadId:entry.id,includeTurns:false})
  return checkThread(thread,projectId,roots,entry)
}

export function ordinaryTestMain(entry,roots) {
  return entry.kind==='ordinary' && entry.parent===undefined && roots.includes(entry.cwd) &&
    (entry.source===null || entry.source==='user')
}

// Only the exact ID returned by creation in this run. A name or directory
// match alone cannot authorize the cleanup of an ordinary conversation.
export async function ordinaryRegistration(client,project,id) {
  const {thread}=await client.call('thread/read',{threadId:id,includeTurns:false})
  const entry={id,kind:'ordinary',cwd:project.path,source:thread.threadSource ?? null}
  if (!ordinaryTestMain(entry,[project.path])) throw Error('临时普通会话来源异常。')
  checkThread(thread,project.id,[project.path],entry)
  return entry
}

export async function sideRegistration(client,projectId,roots,threads,parent,id) {
  const main=threads.find(t=>t.id===parent && !t.parent && t.source?.startsWith('forma-doc:'))
  if (!main || threads.some(t=>t.id===id)) throw Error('请核对已登记的只读主聊及本次新建的侧聊。')
  const {cwd}=await testThread(client,projectId,roots,main)
  const entry={id,parent,cwd,source:'user'}
  await testThread(client,projectId,roots,entry)
  return entry
}

export async function removeProject(client,record,indexed=indexedMembers) {
  const {id:projectId,roots,threads,name,token}=record
  if (!token || !projectId || !name || !roots.length) throw Error('工程登记不完整。')
  const known=new Map(threads.map(t=>[t.id,t]))
  if (known.size!==threads.length || threads.some(t=>{
    if (t.kind!==undefined) return !ordinaryTestMain(t,roots)
    if (t.parent===undefined) return !t.source?.startsWith('forma-doc:')
    const main=known.get(t.parent)
    return !main || main.kind==='ordinary' || main.parent!==undefined || !roots.includes(t.cwd) ||
      t.source!=='user' && t.source!==main.source
  })) {
    throw Error('测试会话登记不完整。')
  }
  async function inspect() {
    const {project}=await client.call('project/read',{projectId})
    if (project.id!==projectId || project.name!==name || project.metadata.formaTest!==token ||
        project.roots.length!==roots.length || project.roots.some((r,i)=>r.path!==roots[i])) {
      throw Error('测试工程标识或目录已变化，保留现场。')
    }
    const archivedIds=new Set(), active=new Set()
    for (const archived of [true,false]) {
      const cursors=new Set()
      let cursor
      do {
        if (cursors.has(cursor)) throw Error('无法核实工程成员。')
        cursors.add(cursor)
        const page=await client.call('thread/list',{projectId,archived,cursor,limit:100,
          modelProviders:[],sourceKinds:kinds})
        for (const thread of page.data) {
          if (thread.projectId!==projectId || !known.has(thread.id) || !roots.includes(thread.cwd) ||
              thread.status?.type==='active') {
            throw Error('工程有未登记、已变化或运行中的会话，保留现场。')
          }
          const entry=known.get(thread.id)
          if (entry.kind==='ordinary') checkThread(thread,projectId,roots,entry)
          const target=archived ? archivedIds : active
          target.add(thread.id)
        }
        cursor=page.nextCursor
      } while (cursor)
    }
    // Before the first user message thread/list may omit even named chats.
    // Require a matching indexed identity, not an inference from absence.
    for (const row of indexed(projectId)) {
      if (!known.has(row.id)) throw Error('工程另有会话，保留现场。')
      if (row.archived===undefined) continue // desktop membership only
      const entry=known.get(row.id)
      if (row.source!==entry.source || !roots.includes(row.cwd) || ![0,1].includes(row.archived) ||
          entry.cwd!==undefined && entry.cwd!==row.cwd) {
        throw Error('测试会话索引已变化。')
      }
      const target=row.archived ? archivedIds : active
      target.add(row.id)
    }
    for (const id of known.keys()) {
      if (active.has(id)===archivedIds.has(id)) throw Error('无法核实测试会话状态。')
    }
    return active
  }
  const active=await inspect()
  const order=threads.filter(t=>active.has(t.id)).sort((a,b)=>Number(!!b.parent)-Number(!!a.parent))
  for (const entry of order) {
    const threadId=entry.id
    const thread=await testThread(client,projectId,roots,entry)
    if (thread.status?.type==='active') throw Error('会话尚未结束。')
    const {data}=await client.call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
    if (!Array.isArray(data) || data[0]?.status==='inProgress') throw Error('会话尚未结束。')
  }
  for (const {id:threadId} of order) await client.call('thread/archive',{threadId})
  if ((await inspect()).size) throw Error('未确认归档，保留测试工程。')
  await client.call('project/delete',{projectId})
}
