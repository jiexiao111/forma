import {isAbsolute} from 'node:path'
import {realpath,stat} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {projectInstructions} from './review.mjs'

const project = t => t.projectId ?? null
const samePlace = (a,b) => a.cwd===b.cwd && project(a)===project(b)
const busy = () => Object.assign(new Error('会话正在使用中。'),{code:'BUSY'})

function requireSameThread(thread,before) {
  if (thread?.id!==before.id || thread.ephemeral!==false ||
      thread.threadSource!==before.threadSource || thread.parentThreadId || thread.attachedToThreadId ||
      thread.forkedFromId!==before.forkedFromId || thread.source?.subAgent!==undefined) {
    throw new Error('无法确认原会话。')
  }
  if (thread.status?.type==='active') throw busy()
}

// A settings acknowledgement can precede the durable cwd update. Always
// check via a separate reader, including for compensation after a lost reply.
async function confirm(read,before,location) {
  for (let attempt=0;attempt<16;attempt++) {
    const thread=await read()
    requireSameThread(thread,before)
    if (samePlace(thread,location)) return
    await delay(40)
  }
  throw new Error('无法确认会话的工程和工作目录。')
}

// Keep the writer until the synchronous local commit succeeds. No fork,
// new turn, transcript reconstruction or ordinary-chat permission override.
export async function moveThread({before,expected,read,write,copy,resume,check,commit}) {
  const threadId=before.id
  requireSameThread(before,before)
  if (!isAbsolute(before.cwd) || !isAbsolute(expected.cwd) ||
      await realpath(expected.cwd)!==expected.cwd || !(await stat(expected.cwd)).isDirectory()) {
    throw new Error('无法确认会话工作目录。')
  }
  if (samePlace(before,expected)) return commit()
  const changeDir=before.cwd!==expected.cwd, changeProject=project(before)!==project(expected)
  const setDir=(client,cwd)=>client.call('thread/settings/update',{threadId,cwd})
  const setProject=(client,target)=>client.call('thread/metadata/update',{threadId,projectId:project(target) ?? ''})
  const acquire=async client=>{
    const result=await client.call('thread/resume',{threadId,excludeTurns:true,...resume})
    requireSameThread(result.thread,before)
    check(result)
    return result.thread
  }
  let changedDir=false, changedProject=false
  const restore=async client=>{
    if (client.closed) throw new Error('会话连接已断开。')
    const current=await read()
    requireSameThread(current,before)
    if (![before.cwd,expected.cwd].includes(current.cwd) ||
        ![project(before),project(expected)].includes(project(current))) throw new Error('会话已在别处移动。')
    // Repeat the old cwd even if a timed-out update has not yet been observed.
    if (changedDir) await setDir(client,before.cwd).catch(()=>{})
    if (changedProject && project(current)!==project(before)) {
      await setProject(client,before).catch(()=>{})
    }
    await confirm(read,before,before)
  }
  try {
    await write(async client=>{
      const locked=await acquire(client)
      if (!samePlace(locked,before)) throw new Error('原会话的工程已变化。')
      try {
        if (changeDir) {
          changedDir=true
          await setDir(client,expected.cwd)
          await confirm(read,before,{...before,cwd:expected.cwd})
        }
        if (changeProject) {
          changedProject=true
          await setProject(client,expected)
        }
        await confirm(read,before,expected)
        // Ungrouped managed chats originally looked for ./current.md.
        // Pin that same private copy for future desktop resumes.
        if (copy && !project(before) && project(expected)) {
          await client.call('thread/inject_items',{threadId,items:[{type:'message',role:'developer',
            content:[{type:'input_text',text:projectInstructions(copy)}]}]})
          await confirm(read,before,expected)
        }
        commit()
      } catch(error) {
        try { await restore(client); changedDir=changedProject=false } catch { /* retry with a fresh writer */ }
        throw error
      }
    })
  } catch(error) {
    if (changedDir || changedProject) {
      try {
        await write(async client=>{ await acquire(client); await restore(client) })
      } catch {
        throw Object.assign(new Error('无法核实 Codex 是否已恢复原工程。'),{code:'UNCONFIRMED'})
      }
    }
    throw error
  }
}
