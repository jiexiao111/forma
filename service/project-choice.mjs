import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { Failure } from './failure.mjs'

// Codex lists a project's primary root first, followed by any additional
// directories. Resolve aliases in parallel, but keep the original ordering.
export async function indexProjectRoots(projects) {
  const paths=await Promise.all(projects.map(({path})=>
    typeof path==='string' && isAbsolute(path) ? realpath(path).catch(()=>null) : null))
  const primary=new Map(), roots=new Map()
  projects.forEach((project,i)=>{
    const root=paths[i], {id}=project
    const first=!primary.has(id)
    if (first) primary.set(id,project)
    if (!root) return
    if (!roots.has(root)) roots.set(root,new Map())
    const matches=roots.get(root)
    if (!matches.has(id)) matches.set(id,{project:{...project,path:root},main:primary.get(id),primary:first})
  })
  return roots
}

function candidates(roots,folder) {
  for (let dir=folder;dir!==dirname(dir);dir=dirname(dir)) {
    if (!roots.has(dir)) continue
    const matched=[...roots.get(dir).values()]
    const primary=matched.filter(row=>row.primary)
    return primary.length ? primary : matched
  }
  return []
}

export class ProjectCancelled extends Failure {
  constructor() { super('已取消选择工程。',409) }
}

export async function matchProject(app,folder,docId) {
  const order=app.openOrder
  const matches=candidates(await app.projectRoots(),folder)
  if (matches.length<=1) return matches[0]?.project
  const preferred=matches.find(row=>row.project.id===app.library.defaultProject?.id)
  if (preferred) return preferred.project
  if (!app.chooseProject) throw new Failure('多个 Codex 工程共用这个目录，请在 Forma 中选择工程。',409)

  const projects=matches.map(({main:{id,name,path}})=>({id,name,path}))
  const selected=await app.chooseProject({folder:matches[0].project.path,projects,docId})
  if (!selected) throw new ProjectCancelled()
  // A choice is valid only for the same directory, project and priority.
  // Never pick a replacement automatically while the menu is open.
  const original=matches.find(row=>row.project.id===selected)
  const latest=candidates(await app.projectRoots(),folder).find(row=>row.project.id===selected)
  if (order!==app.openOrder || !original || !latest || original.primary!==latest.primary ||
      original.project.path!==latest.project.path || original.main.path!==latest.main.path ||
      original.main.name!==latest.main.name) {
    throw new Failure('工程目录已变化，请重新选择工程。',409)
  }
  return latest.project
}

// This channel is private to the native app. A web page cannot submit an ID.
export class ProjectChoices {
  #pending
  constructor(notify,timeout=120_000) {
    this.notify=notify
    this.timeout=timeout
  }
  close() {
    this.notify=null
    if (this.#pending) this.finish({token:this.#pending.token})
  }
  request(details) {
    if (!this.notify) return
    if (this.#pending) throw new Failure('请先完成上一次工程选择。',409)
    const token=randomUUID()
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.finish({token}),this.timeout)
      this.#pending={token,resolve,timer}
      try { this.notify({event:'chooseProject',projectChoice:{...details,token,expiresAt:Date.now()+this.timeout}}) }
      catch (error) {
        clearTimeout(timer)
        this.#pending=undefined
        reject(error)
      }
    })
  }
  finish({token,projectId}) {
    const pending=this.#pending
    if (!pending || token!==pending.token) return
    this.#pending=undefined
    clearTimeout(pending.timer)
    pending.resolve(projectId)
  }
}
