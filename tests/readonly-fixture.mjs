import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {Workbench} from '../service/workbench.mjs'

export async function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-delivery-')))
  const home=join(root,'profile'), turns=[]
  const bridge={
    async create() { return randomUUID() },
    async read(id) { return {busy:false,turns:id===threadId ? [...turns] : []} },
    async close() {}
  }
  const app=new Workbench({home,bridge})
  clearInterval(app.timer)
  t.after(async()=>{await app.close(); fs.rmSync(root,{recursive:true,force:true})})
  await app.command({action:'new'})
  const view=app.current, threadId=view.task.data.current, folder=view.workspace.folder
  const cli=(args,input,id=threadId)=>JSON.parse(execFileSync('./bin/forma',args,{
    env:{...process.env,FORMA_HOME:home,CODEX_THREAD_ID:id},
    input:JSON.stringify(input) ?? '',stdio:['pipe','pipe','pipe'],encoding:'utf8'
  }))
  const {scope}=cli(['documents'])
  const reply=payload=>({id:randomUUID(),request:'请把这些改动送审',
    text:'```forma\n'+JSON.stringify(payload)+'\n```'})
  async function poll(...fresh) {
    turns.push(...fresh)
    const watch=view.watching.get(threadId)
    watch.next=0
    app.poll()
    await setImmediate()
    assert(!view.reading.has(threadId))
    assert.equal(view.session.status,'connected')
  }
  const review=()=>app.request(view,'taskreview',{documentId:view.doc.id})
  return {root,home,app,view,threadId,folder,cli,scope,poll,reply,review}
}
