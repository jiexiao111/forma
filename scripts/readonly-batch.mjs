// Isolated desktop experiment only. Never install this as a user-facing write
// endpoint. Only the host chooses the task, paths, operation and expected turn.
import {randomUUID} from 'node:crypto'
import {basename,dirname,join,sep} from 'node:path'
import {lstatSync,realpathSync} from 'node:fs'
import {agentScope,readReferenceDocuments,readNamedDocuments,submitDocuments} from '../service/agent-documents.mjs'
import {documentFolderName} from '../service/task-directories.mjs'

function requireThat(condition) {
  if (!condition) throw Error('只读实验的任务、轮次或建议不匹配，未送审。')
}

const exact=(o,keys)=>o && typeof o==='object' && !Array.isArray(o) &&
  Object.keys(o).length===keys.length && keys.every(k=>Object.hasOwn(o,k))

// The desktop test sender creates delegated turns without a userMessage.
// Use only the exact turn receipt issued by the test sender. This is separate
// from Forma's production polling rules, which require a user message.
export function trialAnswer(turns,turnId) {
  const matches=turns.filter(t=>t.id===turnId)
  requireThat(matches.length===1 && matches[0].status==='completed')
  const answers=matches[0].items.filter(i=>i.type==='agentMessage' && i.phase==='final_answer')
  requireThat(answers.length===1 && typeof answers[0].text==='string')
  return {id:turnId,text:answers[0].text}
}

function checkTarget(workspace,target) {
  const {name,create}=target
  requireThat(typeof name==='string' && exact(target,create===true?['name','create']:['name']))
  const parts=name.split('/'),file=parts.pop()
  let folder=workspace.folder
  for (const part of parts) {
    requireThat(documentFolderName(part))
    folder=join(folder,part)
    requireThat(lstatSync(folder).isDirectory())
    workspace.checkedFolder(folder)
  }
  // New drafts are allowed only in explicitly selected, existing directories.
  workspace.documentPath(folder,file,create===true)
  return {name,create:create===true}
}

export function prepareBatch(view,targets) {
  const {task,workspace}=view
  const root=dirname(workspace.library.home)
  requireThat(/^forma-readonly-[a-zA-Z0-9]+$/.test(basename(root)) && realpathSync(root)===root &&
    workspace.folder.startsWith(root+sep) && workspace.owner===task)
  const author=task.data.current,scope=agentScope(workspace)
  const session=task.data.sessions.find(s=>s.id===author)
  function bound() {
    requireThat(scope && author && session && (session.kind===undefined || session.kind==='readonly') &&
      session.id===author && !task.data.detached &&
      task.data.current===author && task.data.sessions.includes(session) &&
      view.task===task && view.workspace===workspace && agentScope(workspace)===scope)
  }
  bound()
  requireThat(Array.isArray(targets) && targets.length>0 && targets.length<=100)
  const plan=targets.map(t=>checkTarget(workspace,t))
  requireThat(new Set(plan.map(t=>t.name.normalize().toLowerCase())).size===plan.length)
  const names=plan.filter(t=>!t.create).map(t=>t.name)
  // Read just the proposed targets. Do not publish working copies at request time.
  const sources=names.length?readReferenceDocuments(workspace,names):[]
  const ticket=randomUUID()
  let expected,consumed=false
  return Object.freeze({
    ticket,
    bind(threadId,turnId) {
      bound()
      requireThat(!expected && threadId===author && typeof turnId==='string' && turnId.length>0)
      expected=turnId
    },
    // The host verifies both the saved policy and the actual turn first.
    collect({threadId,turn,verified}) {
      bound()
      requireThat(verified===true && !consumed && threadId===author && expected && turn?.id===expected)
      consumed=true
      requireThat(typeof turn.text==='string' && Buffer.byteLength(turn.text)<=2_000_000)
      let result
      try { result=JSON.parse(turn.text) } catch { throw Error('无法识别只读实验回复，未送审。') }
      requireThat(exact(result,['ticket','changes']) && result.ticket===ticket &&
        Array.isArray(result.changes) && result.changes.length===plan.length)
      const entries=plan.map(({name,create},i)=>{
        const change=result.changes[i]
        requireThat(exact(change,['slot','before','after']) && change.slot===i+1)
        const {before,after}=change
        requireThat(typeof before==='string' && typeof after==='string' && before!==after)
        if (create) {
          requireThat(before==='' && after.trim())
          checkTarget(workspace,{name,create:true})
          return {name,create:true,text:after}
        }
        return {name,edits:[{before,after}]}
      })
      const docs=names.length?readNamedDocuments(workspace,names,author):[]
      let index=0
      for (const entry of entries) {
        if (entry.create) continue
        const doc=docs[index]
        requireThat(doc.document===entry.name)
        if (doc.text!==sources[index++].text) throw Error('正文已变化，本批未送审。请重新读取后再试。')
        entry.version=doc.version
      }
      // Synchronous preflight and rollback are shared with ordinary batches.
      return submitDocuments(workspace,entries,[],author)
    }
  })
}
