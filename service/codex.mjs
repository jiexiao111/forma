import {generateEdits} from './regenerate.mjs'
import { realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { CodexRPC, codexPath } from './codex-rpc.mjs'
import { wakeComment } from './comment-wake.mjs'
import { desktopProjects } from './desktop-projects.mjs'
import { checkDesktopReadOnly, checkEmptyOrdinary } from './desktop-readonly.mjs'
import { moveThread } from './move-thread.mjs'
import { projectInstructions } from './review.mjs'
import { Failure } from './failure.mjs'

const source = 'forma-doc'
const policy = { sandbox: 'read-only', approvalPolicy: 'never' }
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const cleanLabel = name => typeof name === 'string' ? name.replace(/[\x00-\x1f\x7f]+/g,' ').trim() : ''
const mainSources = ['cli','vscode','appServer','exec','unknown']
const visibleThreads = {currentAccountOnly:true,includeAttachedThreads:false,useStateDbOnly:true}
const managed = tag => tag === source || (typeof tag === 'string' && tag.startsWith(source + ':'))
const mainThread = thread => thread?.ephemeral === false && !thread.parentThreadId &&
  !thread.attachedToThreadId && thread.source?.subAgent === undefined
const createdAt = thread => Number.isSafeInteger(thread.createdAt) ? thread.createdAt * 1000 : 0

async function activeOwner(client) {
  const {activeSessionId,sessions}=await client.call('accountSession/list',{refreshWorkspaceMetadata:false})
  const active=sessions.filter(s=>s.isActive===true)
  const owner=active[0]
  if (active.length===1 && owner.sessionId===activeSessionId &&
      [activeSessionId,owner.userId,owner.selectedWorkspaceAccountId].every(v=>typeof v==='string' && v.trim())) return owner
}

// Codex exposes archive state through scoped lists, not thread/read. Retain
// only label metadata, including when an archived chat cannot be read.
async function listedThreads(client,includedThreadIds,archived,scope) {
  const found=new Map(), visited=new Set()
  let cursor
  do {
    if (visited.has(cursor)) throw new Error('Codex 会话列表不完整。')
    visited.add(cursor)
    const page=await client.call('thread/list',{...scope,includedThreadIds,archived,cursor,limit:100,
      modelProviders:[],sourceKinds:mainSources})
    for (const thread of page.data) {
      if (!includedThreadIds.includes(thread?.id)) continue
      const {id,name,cwd,projectId}=thread
      found.set(id,{name,cwd,projectId,archived,busy:thread.status?.type==='active'})
    }
    cursor=page.nextCursor
  } while (cursor && found.size<includedThreadIds.length)
  return found
}

// The desktop groups chats by cwd. With a shared project root, distinguish
// documents by their own persistent source tag as well as the thread ID.
function binding(directory, project, projectTag=!!project) {
  // threadSource is fixed at creation, including after joining/leaving a project.
  const threadSource=projectTag ? source+':'+basename(directory) : source
  if (!project) return {cwd:directory,threadSource}
  return {cwd:project.path,threadSource,projectId:project.id,
    runtimeWorkspaceRoots:[directory],config:{project_doc_max_bytes:0}}
}

function checkIdentity(thread, expected, id, directoryMode='strict') {
  if (!id || !uuid.test(id) || thread?.id !== id ||
      thread.threadSource !== expected.threadSource || !mainThread(thread) || thread.forkedFromId) {
    throw new Error('无法确认这条会话属于当前任务。请核对任务和会话，或选择其他会话。')
  }
  // The desktop and app-server can retain different project identifiers.
  // Allow only the exact old value recorded at a confirmed native move.
  if ((thread.projectId ?? null) !== (expected.projectId ?? null) &&
      (thread.projectId ?? null) !== expected.desktop?.previousProjectId) {
    throw new Error('会话所属工程与记录不符。请在 Codex 中核对工程后重试。')
  }
  const moving=expected.desktop?.pending
  if (thread.cwd===expected.cwd || moving && thread.cwd===moving.from) return expected
  // Only an existing task-specific tag can identify a chat independently
  // of its working directory. Never follow another move during resume or polling.
  if (moving || expected.threadSource===source || !expected.projectId ||
      thread.projectId!==expected.projectId || typeof thread.cwd!=='string' ||
      !isAbsolute(thread.cwd) || thread.cwd.includes('\0')) {
    throw new Error('会话的工作目录已变化，无法确认它仍属于当前任务。请在 Codex 中核对工程和目录。')
  }
  if (directoryMode!=='recover') {
    const error=new Error('会话的工作目录已变化，请重新核对。')
    if (directoryMode==='poll') error.code='CWD_CHANGED'
    throw error
  }
  // The new directory was reported under the actual target project.
  // A previous native move no longer warrants accepting its old project ID.
  return {...expected,cwd:thread.cwd,desktop:undefined}
}

function checkPolicy(result, expected) {
  if (result.sandbox?.type !== 'readOnly' || result.approvalPolicy !== 'never') {
    throw new Error('无法确认会话的只读权限。请在 Codex 中检查权限后重试。')
  }
  if (expected.runtimeWorkspaceRoots && (result.runtimeWorkspaceRoots?.length !== 1 ||
      result.runtimeWorkspaceRoots[0] !== expected.runtimeWorkspaceRoots[0])) {
    throw new Error('会话的工作目录未指向本任务的文档副本。请重新连接 Codex 后重试。')
  }
}

function answer(turn) {
  if (turn.status !== 'completed' || !turn.id) return
  const questions = turn.items.filter(it => it.type === 'userMessage')
  const request = questions.flatMap(q => q.content.filter(c => c.type === 'text').map(c => c.text)).join('\n')
  const final = turn.items.findLast(it => it.type === 'agentMessage' &&
    (it.phase === 'final_answer' || it.phase == null))
  if (!request.trim() || !final?.text?.trim()) return
  return { id: turn.id, request, text: final.text, completedAt: (turn.completedAt ?? turn.startedAt ?? 0) * 1000 }
}

// A different desktop process may still be writing a partial turn. The busy
// indicator can expire, but the next poll must still revisit that turn.
const unfinished=turn=>turn.status==='inProgress' || turn.status==='interrupted' && !turn.completedAt

export class CodexBridge {
  #executable
  #codexHome
  #readers = new Map()
  #writers = new Set()
  #verified = new Map()
  #desktop
  #projectLabels
  #closed = false

  regenerate(input,signal) { return generateEdits(this.#executable,input,signal) }

  constructor({ executable = codexPath(), desktop, projectLabels = desktopProjects,
    codexHome = process.env.CODEX_HOME || join(homedir(),'.codex') } = {}) {
    this.#executable = executable
    this.#codexHome = codexHome
    this.#desktop = desktop
    this.#projectLabels = projectLabels
  }

  // Keep the polling process independent from the process that initializes
  // the chat. A loaded writer owns the session and can hide desktop turns.
  async #readClient(projects = false) {
    if (this.#closed) throw new Error('Codex 连接已关闭。')
    // A slow experimental project list must not disconnect active documents.
    let client = this.#readers.get(projects)
    if (!client || client.closed) {
      client = new CodexRPC(this.#executable, homedir(), projects)
      this.#readers.set(projects,client)
    }
    try {
      await client.ready
      return client
    } catch (error) {
      await client.close()
      throw error
    }
  }

  async commentClient() { return this.#readClient(true) }

  async wakeComment(batch) {
    if (!this.#closed) await wakeComment(this.#codexHome,batch)
  }

  async projects({allRoots=false}={}) {
    const client = await this.#readClient(true)
    const projects = new Map()
    const visited = new Set()
    let cursor
    do {
      if (visited.has(cursor)) throw new Error('Codex 工程列表不完整。')
      visited.add(cursor)
      const page = await client.call('project/list', {limit:100,cursor})
      for (const {id,name,roots} of page.data) {
        if (typeof id !== 'string' || !id || !Array.isArray(roots)) continue
        const paths = roots.map(root=>root?.path).filter(p=>typeof p==='string' && isAbsolute(p))
        if (!paths.length) continue
        const label = cleanLabel(name)
        const title = label || basename(paths[0]) || paths[0]
        projects.set(id,(allRoots ? paths : paths.slice(0,1)).map(path=>({id,name:title,path})))
      }
      cursor = page.nextCursor
    } while (cursor)
    return [...projects.values()].flat()
  }

  // Display only. A renamed or moved chat must still be identifiable even
  // when its old binding can no longer pass the checks required for resume.
  async sessionLabels(sessions,{archiveCandidates}={}) {
    const valid = sessions.filter(s => typeof s.id === 'string' && uuid.test(s.id))
    if (!valid.length) return []
    const desktopNames = this.#projectLabels(valid.map(s => s.id))
    const client = await this.#readClient(true).catch(() => null)
    const ids = [...new Set(valid.map(s=>s.id))]
    const threads = new Map(), unlisted = new Set()
    for (let i=0; client && !client.closed && i<ids.length; i+=100) {
      const batch=ids.slice(i,i+100)
      let complete=true
      for (const archived of [true,false]) {
        const remaining=batch.filter(id=>!threads.has(id))
        if (!remaining.length) break
        const listed=await listedThreads(client,remaining,archived).catch(()=>null)
        if (!listed) { complete=false; continue }
        for (const [id,thread] of listed) threads.set(id,thread)
      }
      // A failed lookup is not an empty list. Only the workbench menu
      // requests the additional check, never automatic session selection.
      if (complete && archiveCandidates) {
        for (const id of batch) if (!threads.has(id) && archiveCandidates.has(id)) unlisted.add(id)
      }
    }
    // Missing from both lists is unknown, not proof of either state.
    // Unindexed or partially indexed chats can still have a live title.
    const missing=ids.filter(id=>!threads.get(id)?.name || threads.get(id).projectId===undefined)
    for (let i=0; client && !client.closed && i<missing.length; i+=6) {
      await Promise.all(missing.slice(i,i+6).map(async id => {
        const result = await client.call('thread/read',{threadId:id,includeTurns:false}).catch(() => null)
        const thread = result?.thread
        if (thread?.id === id) {
          const {name,cwd,projectId} = thread
          const listed=threads.get(id)
          let archived=listed?.archived
          if (unlisted.has(id) && await this.#canArchiveEmpty(client,id,archiveCandidates.get(id),thread).catch(()=>false)) {
            archived=false
          }
          threads.set(id,{name:name || listed?.name,cwd:cwd ?? listed?.cwd,
            projectId:projectId===undefined ? listed?.projectId : projectId,archived})
        }
      }))
    }
    const labels=await this.#labels(valid,threads,await desktopNames)
    for (const label of labels) {
      const archived=threads.get(label.id)?.archived
      if (typeof archived==='boolean') label.archived=archived
    }
    return labels
  }

  async #labels(valid,threads,names) {
    const projects = valid.some(s => !names.has(s.id) && threads.has(s.id) &&
      (s.desktop || threads.get(s.id).projectId !== null))
      ? await this.projects().catch(() => null) : null
    return valid.map(({id,project,desktop}) => {
      const thread = threads.get(id)
      const label = {id,title:cleanLabel(thread?.name) || undefined}
      if (names.has(id)) {
        label.project = cleanLabel(names.get(id)) || null
      } else if (thread) {
        const projectId = desktop && (thread.projectId ?? null) === desktop.previousProjectId
          ? project?.id : thread.projectId
        if (projectId) label.project = projects?.find(p => p.id === projectId)?.name
        else if (projectId === null) label.project = null
        else if (projects) {
          // Older protocol versions lack projectId. Only a unique primary
          // root can identify a project, never an extra access directory.
          const matches = projects.filter(p => p.path === thread.cwd)
          if (matches.length <= 1) label.project = matches[0]?.name ?? null
        }
      }
      return label
    })
  }

  // Restrict both discovery and the final single-ID lookup to the current
  // account. Keep previews, transcript data and filesystem paths out of the UI.
  async listThreads({query='',cursor,threadId,cwd,readonlyIds=[]}={}) {
    if (threadId !== undefined && (typeof threadId !== 'string' || !uuid.test(threadId))) {
      throw new Error('会话编号无效。')
    }
    if (typeof query !== 'string' || (cursor != null && typeof cursor !== 'string')) {
      throw new Error('请重新搜索 Codex 会话。')
    }
    const client=await this.#readClient(true)
    const page=await client.call('thread/list',{
      ...visibleThreads,archived:false,
      modelProviders:[],sourceKinds:mainSources,sortKey:'updated_at',sortDirection:'desc',limit:30,
      cursor,searchTerm:query.trim() || undefined,includedThreadIds:threadId ? [threadId] : undefined
    })
    if (!Array.isArray(page?.data) || page.nextCursor != null &&
        (typeof page.nextCursor !== 'string' || page.nextCursor === cursor)) {
      throw new Error('Codex 会话列表不完整。')
    }
    const rows=new Map(), known=new Set(readonlyIds)
    const tag=cwd && source+':'+basename(cwd)
    for (const thread of page.data) {
      if (!mainThread(thread) || typeof thread.id !== 'string' || !uuid.test(thread.id) ||
          (threadId && thread.id!==threadId)) continue
      if (managed(thread.threadSource)) {
        if (thread.forkedFromId) continue
        // A project move can change cwd while leaving the original untagged
        // source intact. Only a saved record from this task can vouch for it.
        if (cwd && thread.threadSource!==tag &&
            !(thread.threadSource===source && (thread.cwd===cwd || known.has(thread.id)))) continue
      }
      rows.set(thread.id,thread)
    }
    const ids=[...rows.keys()]
    const labels=await this.#labels(ids.map(id=>({id})),rows,await this.#projectLabels(ids))
    const threads=labels.map(({id,title,project})=>{
      const thread=rows.get(id)
      return {id,title:title ?? '',project:project ?? null,createdAt:createdAt(thread),
        kind:managed(thread.threadSource) ? 'readonly' : 'ordinary'}
    })
    return {threads,nextCursor:page.nextCursor ?? null}
  }

  async #writer(cwd, projects, action) {
    if (this.#closed) throw new Error('Codex 连接已关闭。')
    const client = new CodexRPC(this.#executable, cwd, projects)
    this.#writers.add(client)
    try {
      await client.ready
      const info = await client.call('account/read', { refreshToken: false })
      if (info.requiresOpenaiAuth && !info.account) throw new Error('请先登录 Codex。')
      return await action(client)
    } finally {
      await client.close()
      this.#writers.delete(client)
    }
  }

  async #thread(threadId) {
    const client = await this.#readClient()
    const { thread } = await client.call('thread/read', { threadId, includeTurns: false })
    return thread
  }

  async #metadata(expected, threadId) {
    const thread = await this.#thread(threadId)
    checkIdentity(thread, expected, threadId)
    return thread
  }

  // Normal opens use metadata alone. Never enroll an ordinary chat in
  // document suggestion polling or load its transcript.
  async #ordinaryThread(threadId, projects = false) {
    if (typeof threadId !== 'string' || !uuid.test(threadId)) throw new Error('会话编号无效。')
    const client = await this.#readClient(projects)
    const { thread } = await client.call('thread/read', { threadId, includeTurns: false })
    if (thread?.id !== threadId || !mainThread(thread)) {
      throw new Error('请在可保留的 Codex 主会话中打开 Forma。')
    }
    if (managed(thread.threadSource)) {
      throw new Error('这是 Forma 创建的只读会话，请从 Forma 菜单打开文档。')
    }
    return thread
  }

  async checkOrdinary(threadId) {
    await this.#ordinaryThread(threadId)
    return true
  }

  // Older unlinks removed the entire record. A shared project directory
  // alone is never evidence that a chat used this task's private copy.
  async originalSession(threadId,cwd) {
    if (typeof threadId !== 'string' || !uuid.test(threadId)) throw new Error('会话编号无效。')
    cwd=await realpath(cwd)
    const client=await this.#readClient(true)
    const {thread}=await client.call('thread/read',{threadId,includeTurns:false})
    const projectTag=thread?.threadSource===source+':'+basename(cwd)
    if (!projectTag && (thread?.threadSource!==source || thread.cwd!==cwd)) {
      throw new Error('此只读会话只能重新绑定到原任务。')
    }
    const session={id:threadId,createdAt:createdAt(thread),projectTag}
    if (thread.projectId != null) {
      const projects=await this.projects({allRoots:true})
      const project=projects.find(p=>p.id===thread.projectId && p.path===thread.cwd)
      if (!project) throw new Error('无法确认原会话的工程和工作目录。')
      session.project={id:project.id,path:project.path}
    }
    checkIdentity(thread,binding(cwd,session.project,projectTag),threadId)
    return session
  }

  // Before the first user message Codex omits even a named, open chat
  // from thread/list. Only check an already verified Forma binding by ID.
  // Never resume a writer or alter the permissions to make a check pass.
  async #unlistedReadOnly(client,id,{requireIdle=false,thread}={}) {
    const session=this.#verified.get(id)
    if (!session || session.observing || session.expected.desktop?.pending) return false
    const {expected}=session
    const owner=await activeOwner(client)
    if (!owner) return false
    thread ??= (await client.call('thread/read',{threadId:id,includeTurns:false})).thread
    checkIdentity(thread,expected,id)
    if (thread.canAcceptDirectInput===false || thread.status?.type==='systemError' ||
        requireIdle && !['idle','notLoaded'].includes(thread.status?.type)) return false
    // A projectless chat uses its private copy as both cwd and sole root.
    const target=expected.projectId ? expected :
      {...expected,projectId:null,runtimeWorkspaceRoots:[expected.cwd]}
    const valid=await checkDesktopReadOnly(this.#codexHome,thread,target,{owner})
    return valid===true && this.#verified.get(id)===session && session.expected===expected
  }

  // The menu can reuse its metadata read. The write checks again from scratch.
  async #canArchiveEmpty(client,id,binding,thread) {
    if (binding && (binding.id!==id || binding.archived)) return false
    if (binding?.kind==='ordinary') {
      thread ??= (await client.call('thread/read',{threadId:id,includeTurns:false})).thread
      if (thread?.id!==id || !mainThread(thread) || thread.forkedFromId || !mainSources.includes(thread.source) ||
          thread.canAcceptDirectInput===false || !['idle','notLoaded'].includes(thread.status?.type)) return false
      return await checkEmptyOrdinary(this.#codexHome,thread,await activeOwner(client)) && !await this.#latestTurn(id)
    }
    if (!await this.#unlistedReadOnly(client,id,{requireIdle:true,thread})) return false
    return (await this.#latestTurn(id))?.status!=='inProgress'
  }

  // Automatic selection and history switches require explicit list membership.
  // Only a request for one already-bound chat can use the first-message check.
  async activeThreadIds(ids,{listedOnly=false}={}) {
    const valid=[...new Set(ids)].filter(id=>typeof id==='string' && uuid.test(id))
    const active=new Set()
    if (!valid.length) return active
    const client=await this.#readClient(true)
    for (let i=0;i<valid.length;i+=100) {
      const batch=valid.slice(i,i+100)
      const listed=await listedThreads(client,batch,false,visibleThreads).catch(()=>null)
      for (const id of batch) if (listed?.has(id)) active.add(id)
      if (!listedOnly && ids.length===1 && listed && !active.size &&
          await this.#unlistedReadOnly(client,batch[0]).catch(()=>false)) active.add(batch[0])
    }
    return active
  }

  // Only a positive match for this exact ID can close its binding. A
  // missing or unindexed chat is not evidence of another chat to resume.
  async isArchived(id,confirmActive=false) {
    if (!uuid.test(id)) return
    const client=await this.#readClient(true)
    if ((await listedThreads(client,[id],true,visibleThreads)).has(id)) return true
    // Missing from the archive index is insufficient to reopen a closed
    // session, especially across restarts and account changes.
    if (confirmActive && (await listedThreads(client,[id],false,visibleThreads)).has(id)) return false
  }

  async setArchived(threadId,archived,binding) {
    if (typeof threadId!=='string' || !uuid.test(threadId) || typeof archived!=='boolean') {
      throw new Failure('请选择要操作的会话。')
    }
    return this.#writer(homedir(),true,async client=>{
      // A stale menu must never invert a change already made in Codex.
      const lookup=async state=>(await listedThreads(client,[threadId],state,visibleThreads)).get(threadId)
      const before=await lookup(!archived)
      if (!before) {
        if (await lookup(archived)) return
        // Only explicit archive can use the empty-chat check. The binding
        // comes from the workbench, never from the HTTP request body.
        if (!archived || !await this.#canArchiveEmpty(client,threadId,binding).catch(()=>false)) {
          throw new Failure('无法核对会话状态，请在 Codex 中确认后重试。',409)
        }
      } else if (archived && (before.busy || (await this.#latestTurn(threadId))?.status==='inProgress')) {
        throw new Failure('会话正在处理请求，请在完成后归档。',409)
      }
      const result=await client.call(archived ? 'thread/archive' : 'thread/unarchive',{threadId})
      if (!archived && result?.thread?.id!==threadId) throw new Failure('无法确认取消归档的结果，请重新打开会话菜单。',503)
    })
  }

  async #latestTurn(threadId) {
    const client=await this.#readClient(true)
    const {data}=await client.call('thread/turns/list',{
      threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'
    })
    if (!Array.isArray(data) || (data.length && !data[0]?.id)) throw new Error('无法核对会话轮次。')
    return data[0]
  }

  async directoryStatus(session,cwd) {
    const {id,project,desktop}=session
    const latest=await this.#latestTurn(id)
    if (!latest || latest.id===desktop.pending.turnId) return 'waiting'
    const thread=session.kind==='ordinary' ? await this.#ordinaryThread(id,true)
      : await this.#metadata({...binding(await realpath(cwd),project,session.projectTag),desktop},id)
    if (thread.cwd===project.path) return 'verified'
    return latest.status==='inProgress' ? 'waiting' : 'mismatch'
  }

  // A native menu exposes names, not project IDs. Resolve the chosen root
  // again on each side of the dialog. Added access to the old project's
  // folder is allowed, replacement of the original destination is not.
  async #desktopProject(project) {
    const projects=await this.projects({allRoots:true})
    const roots=projects.filter(p=>p.id===project.id)
    const target=roots[0]
    if (!target?.name || projects.some(p=>p.id!==target.id && p.name.normalize()===target.name.normalize())) {
      throw new Failure('无法唯一识别目标 Codex 工程，请检查工程名称。',409)
    }
    const paths=await Promise.all(roots.map(p=>realpath(p.path).catch(()=>null)))
    if (!paths[0] || !paths.includes(project.path) || !(await stat(paths[0])).isDirectory()) {
      throw new Failure('目标工程目录已变化，请重新选择。',409)
    }
    return {...target,path:paths[0]}
  }

  async rebind({cwd,session,folder,project,url},commit) {
    const threadId=session.id, ordinary=session.kind==='ordinary'
    cwd=await realpath(cwd)
    const tag=session.projectTag ?? !!session.project
    const before=ordinary ? await this.#ordinaryThread(threadId,true)
      : await this.#metadata({...binding(cwd,session.project,tag),desktop:session.desktop},threadId)
    if (this.#desktop && project) {
      if (before.status?.type==='active') throw Object.assign(new Error(),{code:'BUSY'})
      const target=await this.#desktopProject(project)
      if (!before.name?.trim() || !url) throw new Failure('请先为当前 Codex 会话命名并打开工作台。')
      const latest=await this.#latestTurn(threadId)
      if (latest?.status==='inProgress') throw Object.assign(new Error(),{code:'BUSY'})
      const ok=await this.#desktop.request({title:before.name,project:target.name,url})
      if (!ok) return
      const confirmed=await this.#desktopProject(project)
      if (confirmed.name!==target.name || confirmed.path!==target.path) {
        throw new Failure('Codex 工程已变化，请重新选择。',409)
      }
      const desktop={previousProjectId:before.projectId ?? null}
      if (before.cwd!==target.path) desktop.pending={from:before.cwd,turnId:latest?.id ?? null}
      const expected={...binding(cwd,target,tag),desktop}
      const after=ordinary ? await this.#ordinaryThread(threadId,true) : await this.#metadata(expected,threadId)
      if (after.name!==before.name || after.threadSource!==before.threadSource ||
          after.forkedFromId!==before.forkedFromId) throw new Failure('无法核对迁移后的会话。',409)
      commit({project:target,desktop})
      const verified=this.#verified.get(threadId)
      if (verified && !ordinary) verified.expected=expected
      return
    }
    const expected=ordinary ? {cwd:project?.path ?? folder,projectId:project?.id}
      : binding(cwd,project,tag)
    const read=async()=>{
      const client=await this.#readClient(true)
      return (await client.call('thread/read',{threadId,includeTurns:false})).thread
    }
    await moveThread({
      before,expected,read,commit,write:fn=>this.#writer(cwd,true,fn),
      copy:ordinary || tag ? undefined : cwd,
      resume:ordinary ? {} : {...policy,developerInstructions:projectInstructions(cwd),
        runtimeWorkspaceRoots:[cwd],config:{project_doc_max_bytes:0}},
      check:result=>{
        if (!ordinary) checkPolicy(result,{runtimeWorkspaceRoots:[cwd]})
      }
    })
    const verified=this.#verified.get(threadId)
    if (verified && !ordinary) verified.expected=expected
  }

  async ordinaryProject(threadId) {
    const {projectId,cwd} = await this.#ordinaryThread(threadId,true)
    if (!projectId && !cwd) return
    const projects = await this.projects()
    // Older desktop chats may have only a working directory. A shared
    // directory is not enough to choose between two distinct projects.
    const matches = projects.filter(p => projectId ? p.id === projectId : p.path === cwd)
    if (!projectId && !matches.length) return
    if (matches.length !== 1) throw new Error('无法确认当前会话所属的 Codex 工程，请检查工程后重试。')
    return matches[0]
  }

  async create({ cwd, title, instructions, project, kind='readonly' }) {
    if (!['ordinary','readonly'].includes(kind)) throw new Error('请选择新会话的权限模式。')
    const ordinary=kind==='ordinary'
    cwd = await realpath(cwd)
    // An ordinary chat uses the project's own defaults. Do not send sandbox,
    // approvals, a private working-copy root or a managed thread source.
    const expected = ordinary ? {cwd:project?.path ?? cwd,projectId:project?.id} : binding(cwd,project)
    if (project && !await stat(project.path).then(s=>s.isDirectory(),()=>false)) {
      throw new Error('无法访问工程文件夹，请检查 Codex 工程的位置和访问权限。')
    }
    const checkOrdinary = (thread,id) => {
      if (!uuid.test(id) || thread?.id!==id || !mainThread(thread) || thread.forkedFromId ||
          managed(thread.threadSource) || thread.cwd!==expected.cwd ||
          (thread.projectId ?? null)!==(expected.projectId ?? null)) {
        throw new Error('无法核对新建的 Codex 会话及所属工程，原会话保持不变。')
      }
    }
    const id = await this.#writer(ordinary ? expected.cwd : cwd, true, async client => {
      const result = await client.call('thread/start', {
        ...expected, ephemeral:false, ...(!ordinary && {...policy,developerInstructions:instructions})
      })
      const id = result.thread?.id
      if (ordinary) checkOrdinary(result.thread,id)
      else {
        checkIdentity(result.thread, expected, id)
        checkPolicy(result, expected)
      }
      // The desktop reopens the thread in a separate process. Its first
      // user turn must still know which private copy belongs to this chat.
      // Without a persisted developer item an empty projectless chat can
      // be indexed with the default approval policy instead of "never".
      await client.call('thread/inject_items', {threadId:id, items:[
        {type:'message',role:'developer',content:[{type:'input_text',text:instructions}]}
      ]})
      // Naming also ensures an empty document has a readable session before its first message.
      const name = String(title || 'Forma').replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 150) || 'Forma'
      await client.call('thread/name/set', { threadId: id, name })
      return id
    })
    if (ordinary) {
      checkOrdinary(await this.#ordinaryThread(id,true),id)
      return id
    }
    await this.#metadata(expected, id)
    this.#verified.set(id, { expected })
    return id
  }

  async verify({ cwd, threadId, current = false, project, projectTag, desktop, history=false }) {
    cwd = await realpath(cwd)
    const saved = {...binding(cwd,project,projectTag),desktop}
    if (!uuid.test(threadId)) throw new Error('会话编号无效。')
    this.#verified.delete(threadId)
    // Verify provenance before requesting resume. Never change an unrelated chat's policy.
    const before=await this.#thread(threadId)
    // Reattachment supplies neither flag and must match the saved directory exactly.
    const bound=current===true && !history || history===true && !current
    const expected=checkIdentity(before,saved,threadId,bound ? 'recover' : 'strict')
    const moved=expected.cwd!==saved.cwd
    if (desktop?.pending && current) {
      // Do not resume the old directory or compete with the desktop writer.
      this.#verified.set(threadId,{expected,observing:true})
      return 'observing'
    }
    // Reuse the readers, never a previous permission decision. Only an
    // existing, task-tagged binding may skip a full resume.
    const tagged=expected.threadSource!==source && expected.projectId && !desktop?.pending
    const candidate=before.path && tagged
    let reuse=false
    if ((history || moved) && tagged && before.projectId===expected.projectId) {
      const local=await checkDesktopReadOnly(this.#codexHome,before,expected)
      if (local===false) throw new Error('会话的只读设置或文档副本与当前任务不符。请在 Codex 中核对后重试。')
      if (local) {
        const active=await this.activeThreadIds([threadId],{listedOnly:true}).catch(()=>null)
        reuse=active?.has(threadId) ?? false
      }
    }
    const mode = reuse ? 'desktop' : await this.#writer(cwd, !!project, async client => {
      for (let attempt = 0; ; attempt++) {
        try {
          // Existing Forma chats also need the current working-copy contract.
          // Pass it as resume configuration, never as a new turn or chat item.
          const r = await client.call('thread/resume', { threadId, ...policy, excludeTurns: true,
            developerInstructions:projectInstructions(cwd),
            runtimeWorkspaceRoots:expected.runtimeWorkspaceRoots, config:expected.config })
          checkIdentity(r.thread, expected, threadId)
          checkPolicy(r, expected)
          return 'resumed'
        } catch (error) {
          if (error.code !== 'BUSY') throw error
          // A loaded desktop chat can keep its writer indefinitely, even
          // when idle. Release our client before checking the existing reader.
          if ((history || current) && candidate) return 'desktop'
          if (attempt === 2) {
            // Only a previously verified *current* binding can already be
            // running in the desktop. Never take its writer lock, change
            // settings, or use this path to switch to a historical chat.
            if (!current || moved) throw error
            await this.#metadata(expected, threadId)
            return 'observing'
          }
          await delay(200 * (attempt + 1))
        }
      }
    })
    const verified={expected,observing:mode==='observing'}
    if (mode==='desktop') {
      // A move, changed copy or permission change during the account lookup
      // invalidates the selection. Pin the path only after this final check.
      const thread=await this.#metadata(expected,threadId)
      if (before.path!==thread.path || !await checkDesktopReadOnly(this.#codexHome,thread,expected)) {
        if (reuse) throw new Error('会话信息或只读权限已变化，请重新选择会话。')
        throw Object.assign(new Error('会话正在使用中，无法核对只读权限和文档副本。'),{code:'BUSY',retryable:false})
      }
      verified.desktopPath=thread.path
    }
    this.#verified.set(threadId,verified)
    const result={}
    if (verified.desktopPath) result.desktopReadOnly=true
    if (moved) result.project={id:expected.projectId,path:expected.cwd}
    if (result.desktopReadOnly || result.project) return result
    return mode === 'observing' ? mode : true
  }

  forget(threadId) {
    this.#verified.delete(threadId)
  }

  // A reattached chat must pass the full historical-chat policy check.
  // Only turn headers are needed to exclude old suggestions after restart.
  async reverify({cwd,threadId,project,projectTag,desktop}) {
    let session
    try {
      await this.verify({cwd,threadId,current:false,project,projectTag,desktop})
      session=this.#verified.get(threadId)
      const client=await this.#readClient(true)
      const seen=new Set(), visited=new Set()
      let cursor,checkedThrough
      do {
        if (visited.has(cursor)) throw new Error('Codex 会话轮次不完整。')
        visited.add(cursor)
        const page=await client.call('thread/turns/list',{
          threadId,limit:100,sortDirection:'desc',itemsView:'notLoaded',cursor
        })
        if (!session || session!==this.#verified.get(threadId)) throw new Error('当前会话已变更。')
        if (!Array.isArray(page?.data)) throw new Error('无法核对会话轮次。')
        for (const turn of page.data) {
          if (typeof turn?.id!=='string' || !turn.id || !turn.status) throw new Error('无法核对会话轮次。')
          if (unfinished(turn)) checkedThrough=undefined
          if (turn.status==='completed') {
            seen.add(turn.id)
            checkedThrough??=turn.id
          }
        }
        cursor=page.nextCursor
      } while (cursor)
      session.checkedThrough=checkedThrough
      return [...seen]
    } catch (error) {
      if (!session || session===this.#verified.get(threadId)) this.forget(threadId)
      throw error
    }
  }

  // The watcher supplies its last collected reply. Never retain the text of
  // past replies here or advance past a response the watcher discarded.
  async read(threadId,after) {
    const session = this.#verified.get(threadId)
    if (!session) throw new Error('请先关联会话。')
    const {expected}=session
    const checkSession=()=>{
      if (this.#verified.get(threadId)!==session || session.expected!==expected) throw new Error('当前会话已变更。')
    }
    const meta = await this.#thread(threadId)
    checkSession()
    checkIdentity(meta,expected,threadId,'poll')
    if (session.desktopPath && !await checkDesktopReadOnly(this.#codexHome,meta,expected,{verifiedPath:session.desktopPath})) {
      throw new Error('无法确认会话仍为只读，已暂停读取建议。请检查 Codex 权限后重新连接。')
    }
    const client = await this.#readClient()
    const known = after ?? session.checkedThrough
    const fresh = [], visited=new Set()
    let busy = meta.status?.type === 'active'
    let cursor, checkedThrough, found = false
    checkSession()
    do {
      if (visited.has(cursor)) throw new Error('Codex 会话轮次不完整。')
      visited.add(cursor)
      const page = await client.call('thread/turns/list', {
        threadId, limit: 8, sortDirection: 'desc', itemsView: 'full', cursor
      })
      checkSession()
      for (const turn of page.data) {
        if (known && turn.id === known) { found = true; break }
        // Newest first. Do not skip an older unfinished turn if a newer
        // answer is already visible. The document deduplicates by turn ID.
        if (unfinished(turn)) {
          checkedThrough=undefined
          if (turn.status==='inProgress' || Date.now()-turn.startedAt*1000<180_000) busy=true
        }
        const item = answer(turn)
        if (item) {
          fresh.push(item)
          checkedThrough??=item.id
        }
      }
      cursor = page.nextCursor
    } while (cursor && !found)
    if (found) checkedThrough??=known
    return {busy,checkedThrough,turns:[...new Map(fresh.reverse().map(t=>[t.id,t])).values()]}
  }

  async close() {
    this.#closed = true
    this.#verified.clear()
    await Promise.all([...this.#readers.values(), ...this.#writers].map(client => client.close()))
  }
}
