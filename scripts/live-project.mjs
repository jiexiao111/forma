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

export async function removeProject(client,record,indexed=indexedMembers) {
  const {id:projectId,roots,threads,name,token}=record
  if (!token || !projectId || !name || !roots.length) throw Error('工程登记不完整。')
  const known=new Map(threads.map(t=>[t.id,t.source]))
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
      if (row.source!==known.get(row.id) || !roots.includes(row.cwd) || ![0,1].includes(row.archived)) {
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
  for (const threadId of await inspect()) {
    // List entries can omit threadSource. Read only this known chat's metadata.
    const {thread}=await client.call('thread/read',{threadId,includeTurns:false})
    if (thread.id!==threadId || thread.threadSource!==known.get(threadId) || thread.projectId!==projectId ||
        !roots.includes(thread.cwd) || thread.status?.type==='active') throw Error('会话归属已变化。')
    const {data}=await client.call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
    if (!Array.isArray(data) || data[0]?.status==='inProgress') throw Error('会话尚未结束。')
    await client.call('thread/archive',{threadId})
  }
  if ((await inspect()).size) throw Error('未确认归档，保留测试工程。')
  await client.call('project/delete',{projectId})
}
