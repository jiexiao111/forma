import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProjectChoices } from '../service/project-choice.mjs'

test('only one native picker can answer, and stale replies cannot resolve the next choice',async()=>{
  let prompt
  const choices=new ProjectChoices(event=>{prompt=event.projectChoice},100)
  const first=choices.request({})
  assert.throws(()=>choices.request({}),/上一次/)
  const previous=prompt.token
  choices.finish({token:previous})
  assert.equal(await first,undefined)
  const next=choices.request({})
  choices.finish({token:previous,projectId:'old'})
  choices.finish({token:prompt.token,projectId:'new'})
  assert.equal(await next,'new')
  const last=choices.request({})
  choices.close()
  assert.equal(await last,undefined)
})

test('the menu expires with its request and ignores a late click',async()=>{
  let prompt
  const choices=new ProjectChoices(event=>{prompt=event.projectChoice},10)
  const started=Date.now()
  const pending=choices.request({})
  assert.ok(prompt.expiresAt>=started+10)
  assert.equal(await pending,undefined)
  choices.finish({token:prompt.token,projectId:'late'})
  choices.close()
})

test('the native service can cancel and retry a shared-root launch with other commands queued',{timeout:15000},async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-choice-')))
  const path=join(root,'正文.md')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(path,'原文')
  // Exercise the real stdin loop and replace only the Codex boundary.
  for (const dir of ['service','web']) cpSync(new URL('../'+dir,import.meta.url),join(root,dir),{recursive:true})
  writeFileSync(join(root,'service/profile.mjs'),`
    import {randomUUID} from 'node:crypto'
    export const home=process.cwd()+'/home',defaultPort=0,enableAgent=false
    export const options=()=>({bridge:{
      projects:async()=>['a','b'].map(id=>({id,name:'同名',path:process.cwd()})),
      create:async({project})=>{if(project.id!=='b') throw Error('工程错误');return randomUUID()},
      close:async()=>{}
    }})
  `)
  const child=spawn(process.execPath,['service/main.mjs'],{cwd:root,stdio:['pipe','pipe','inherit']})
  t.after(()=>child.kill())
  const output=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const read=async()=>JSON.parse((await output.next()).value)
  const send=obj=>child.stdin.write(JSON.stringify(obj)+'\n')
  assert.equal((await read()).event,'ready')
  send({action:'open',id:1,path})
  const {projectChoice}=await read()
  assert.deepEqual(projectChoice.projects.map(p=>p.id),['a','b'])
  send({action:'list',id:2})
  send({action:'projectResult',token:projectChoice.token,projectId:''})
  assert.deepEqual(await read(),{id:1,ok:true,cancelled:true})
  assert.equal((await read()).id,2)
  send({action:'open',id:3,path})
  const retry=await read()
  assert.equal(retry.event,'chooseProject')
  send({action:'projectResult',token:retry.projectChoice.token,projectId:'b'})
  assert.match((await read()).url,/^codex:/)
  send({action:'quit',id:4})
  assert.equal((await read()).id,4)
})
