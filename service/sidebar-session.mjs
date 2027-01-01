import { randomUUID } from 'node:crypto'
import { savePageProject, verifyHistory, desktopNote, isTransientConnectionError } from './session-binding.mjs'

const nativeMisses=new Set(['background','window','panel','timeout','permission','ambiguous','unavailable','inactive'])

// Only the menu app can answer. A page never sends a title, project or ID.
export class SidebarChecks {
  #pending=new Map()
  constructor(notify,timeout=3500) {
    this.notify=notify
    this.timeout=timeout
  }
  request({url,choices,fileLaunch}) {
    if (this.#pending.size>=6) return Promise.resolve({reason:'unavailable'})
    const token=randomUUID()
    return new Promise(resolve=>{
      const timer=setTimeout(()=>this.finish({token,result:'timeout'}),this.timeout)
      this.#pending.set(token,{resolve,timer,choices})
      try { this.notify({event:'checkSidebar',sidebar:{token,url,choices,fileLaunch}}) }
      catch { this.finish({token}) }
    })
  }
  finish({token,result,threadId}) {
    const pending=this.#pending.get(token)
    if (!pending) return
    this.#pending.delete(token)
    clearTimeout(pending.timer)
    if (result==='matched' && pending.choices.some(row=>row.id===threadId)) {
      pending.resolve({threadId})
    } else {
      pending.resolve({reason:nativeMisses.has(result) ? result : 'unavailable'})
    }
  }
}

const missed=reason=>({matched:false,reason:reason || 'unknown'})

function candidates(labels,bindings,allowUnassigned=false) {
  const rows=labels.filter(s=>bindings.some(b=>b.id===s.id) &&
    typeof s.title==='string' && s.title.trim() &&
    (allowUnassigned && s.project===null || typeof s.project==='string' && s.project.trim()))
  const unique=rows.filter(s=>s.archived===false &&
    rows.every(other=>other===s || other.title.normalize()!==s.title.normalize()))
  return unique.map(({id,title,project})=>({id,title,project}))
}

// Another task (or a chat never opened with Forma) may have the same title.
// Refuse an incomplete lookup instead of using the first search result.
async function uniqueInAccount(bridge,choice) {
  if (!bridge.listThreads) return false
  const {threads,nextCursor}=await bridge.listThreads({query:choice.title})
  const rows=threads.filter(t=>t.title.normalize()===choice.title.normalize())
  return !nextCursor && rows.length===1 && rows[0].id===choice.id && rows[0].project===choice.project
}

// Files owns the foreground window. Ask for the chat selected in Codex's
// main window, even when another tab covers its workbench or it has none.
export async function currentFileSession(app,bindings,labels) {
  if (!app.detectSession || !app.bridge.listThreads) return
  const active=bindings.filter(s=>labels.get(s.id)?.archived===false)
  if (active.length<2) return
  const choices=candidates([...labels.values()],bindings,true)
  const recent=active[0].id
  if (!choices.some(c=>c.id!==recent)) return
  const identify=()=>app.detectSession({fileLaunch:true,choices})
  try {
    const first=await identify()
    const choice=choices.find(c=>c.id===first?.threadId)
    if (!choice || choice.id===recent || !await uniqueInAccount(app.bridge,choice)) return
    // An unrelated window may have become main during the account lookup.
    if ((await identify())?.threadId===choice.id) return choice.id
  } catch { /* A failed identification leaves the normal recent order intact. */ }
}

export async function detectSidebar(app,view,key,page,body) {
  const {task,doc}=view, {marker,documentId}=body
  if (documentId!==doc.id) return missed('stale')
  if (!app.detectSession || !app.bridge.sessionLabels || view.connecting ||
      Object.keys(body).some(k=>!['marker','documentId'].includes(k))) {
    return missed('unavailable')
  }
  // A pinned page may check its own association, never acquire a different one.
  if (page.pinned ? marker!==undefined :
      !page.needsSelection || typeof marker!=='string' || !/^[a-f0-9]{32}$/.test(marker)) return missed('unknown')
  const url=app.origin+'/d/'+key+'/'+(page.pinned ? '' : '?formaPage='+marker)
  const checks=view.sidebarChecks ??= new Map()
  if (checks.size>=8 && !checks.has(url)) return missed('unavailable')
  const ticket=Symbol(), bindings=task.data.sessions.slice(), order=app.openOrder
  const epoch=app.foregroundEpoch
  checks.set(url,ticket)
  const fresh=()=>checks.get(url)===ticket && !view.connecting && app.openOrder===order && app.foregroundEpoch===epoch &&
    app.views.get(task.id)===view && view.doc===doc && app.addresses.owners.get(key)===task.id &&
    bindings.length===task.data.sessions.length && bindings.every((s,i)=>task.data.sessions[i]===s)

  async function match() {
    const labels=await app.bridge.sessionLabels(bindings)
    if (!fresh()) return missed('stale')
    // The display-only label API can return empty rows while Codex starts.
    if (!labels.some(row=>typeof row.archived==='boolean')) return missed('unavailable')
    const choices=candidates(labels,bindings)
    if (!choices.length) return missed('ambiguous')
    const first=await app.detectSession({url,choices})
    if (!fresh()) return missed('stale')
    const id=first?.threadId
    if (!id) return missed(first?.reason)
    const choice=choices.find(c=>c.id===id)
    if (!choice || page.pinned && page.threadId!==id || !await uniqueInAccount(app.bridge,choice)) {
      return missed(fresh() ? 'ambiguous' : 'stale')
    }
    if (!fresh()) return missed('stale')
    const binding=bindings.find(s=>s.id===id)
    const verified=await verifyHistory(app.bridge,task,binding)
    if (!fresh()) return missed('stale')
    // A user can switch chats or close the tab while Codex verifies the policy.
    const last=await app.detectSession({url,choices})
    if (!fresh()) return missed('stale')
    if (!last?.threadId) return missed(last?.reason)
    if (last.threadId!==id) return missed('stale')
    const connection=task.data.current===id ? view.session : view.connections.get(id)
    if (connection?.status==='archived') return missed('unverified')
    savePageProject(app.bridge,view,binding,verified.project)
    const message=verified.desktopReadOnly ? desktopNote : undefined
    const status={status:'connected',busy:!!connection?.busy,message}
    if (task.data.current===id) view.session=status
    else view.connections.set(id,status)
    if (binding.kind!=='ordinary') {
      const watch=view.watching.get(id) ?? {next:0,reading:false}
      Object.assign(watch,{until:Date.now()+90000,message,observing:false})
      view.watching.set(id,watch)
    }
    const session=app.sessionState(view,{threadId:id,pinned:true})
    return {sessionPath:new URL(view.urlFor(id)).pathname,session}
  }
  let timer
  try {
    const limit=new Promise(resolve=>{timer=setTimeout(()=>resolve(missed(fresh() ? 'timeout' : 'stale')),8000)})
    return await Promise.race([match(),limit])
  } catch (error) {
    if (!fresh()) return missed('stale')
    return missed(isTransientConnectionError(error) ? 'unavailable' : 'unverified')
  }
  finally {
    clearTimeout(timer)
    if (checks.get(url)===ticket) checks.delete(url)
  }
}
