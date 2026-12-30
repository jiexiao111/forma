import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {inputs,InputsChanged,reuseInstalled} from '../scripts/update-checks.mjs'

// Each request is a separate Node process. The fixture uses the real queue,
// shlock, validation and test runners but never starts or installs a real app.
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'forma-queue-'))
  const children=new Set()
  t.after(()=>{
    for (const child of children) child.kill()
    rmSync(root,{recursive:true,force:true})
  })
  const put=(file,text='')=>writeFileSync(join(root,file),text,{mode:0o700})
  const read=file=>readFileSync(join(root,file),'utf8')
  const remove=file=>rmSync(join(root,file),{force:true})
  const queue=join(root,'com.github.jiexiao111.forma.update-queue')
  for (const dir of ['scripts','tests/ui','web','docs']) mkdirSync(join(root,dir),{recursive:true})
  put('history')
  put('hold')
  put('web/app.js','A')
  put('scripts/build.sh','#!/bin/sh\n[ "$1" = --test ] || exit 2\necho build >> history\n')
  put('scripts/check-isolation.mjs',`
    import {existsSync} from 'node:fs'
    import {setTimeout as wait} from 'node:timers/promises'
    for(let i=0;i<400 && existsSync('hold');i++) await wait(25)
    console.log(JSON.stringify({trials:['测试管道退出','macOS 正常退出','菜单退出'],probes:10}))
  `)
  const pass="import test from 'node:test'; test('example',()=>{})"
  put('tests/main.test.mjs',pass)
  put('tests/ui/reader.mjs',pass)
  put('tests/ui/workbench.mjs',pass)
  const entry=new URL('../scripts/update-queue.mjs',import.meta.url).href
  put('request.mjs',`
    import {appendFileSync,readFileSync} from 'node:fs'
    import {queueUpdate} from '${entry}'
    await queueUpdate('.',process.argv.slice(2),async ({migrate,assertUnchanged})=>{
      assertUnchanged()
      appendFileSync('history',(migrate?'migrate ':'install ')+readFileSync('web/app.js','utf8')+'\\n')
      return 'installed'
    },process.cwd())
  `)
  const run=(...args)=>{
    const child=spawn(process.execPath,['request.mjs',...args],{cwd:root,timeout:20000})
    children.add(child)
    let output=''
    for(const stream of [child.stdout,child.stderr]) stream.on('data',chunk=>{output+=chunk})
    const done=new Promise(resolve=>child.on('close',code=>{
      children.delete(child)
      resolve({code,output})
    }))
    return {child,done}
  }
  async function ready(n) {
    for(let i=0;i<300;i++) {
      if(read('history') && existsSync(queue) && readdirSync(queue).filter(x=>x.endsWith('.json')).length>=n) return
      await wait(25)
    }
    assert.fail('requests did not join the queue')
  }
  return {root,run,ready,put,remove,history:()=>read('history').trim().split('\n')}
}

async function success(...jobs) {
  const results=await Promise.all(jobs.map(j=>j.done))
  for (const result of results) assert.equal(result.code,0,result.output)
  return results
}

test('three simultaneous updates share one run; check and signing migration stay separate',async t=>{
  const f=fixture(t)
  const first=f.run()
  await f.ready(1)
  const second=f.run(),third=f.run(),check=f.run('--check')
  await f.ready(4)
  const migrate=f.run('--migrate-signing')
  await f.ready(5)
  f.remove('hold')
  const results=await success(first,second,third,check,migrate)
  assert.equal(results.filter(r=>r.output.includes('已合并重复请求')).length,2)
  assert.match(results[3].output,/仅检查/)
  assert.deepEqual(f.history(),['build','install A','build','build','migrate A'])
})

test('a change while testing drops the old run, rechecks and installs only the latest source',async t=>{
  const f=fixture(t)
  const first=f.run()
  await f.ready(1)
  f.put('web/app.js','B')
  const last=f.run()
  await f.ready(2)
  f.remove('hold')
  await success(first,last)
  assert.deepEqual(f.history(),['build','build','install B'])
  const before=inputs(f.root)
  f.put('docs/guide.md','updated')
  assert.notEqual(inputs(f.root).all,before.all)
  assert.equal(inputs(f.root).app,before.app)
  f.put('web/app.js','C')
  assert.notEqual(inputs(f.root).app,before.app)
})

test('a failed batch reports failure to every caller without blocking a corrected update',async t=>{
  const f=fixture(t)
  f.put('tests/fail.test.mjs',"throw Error('failure')")
  const first=f.run(),second=f.run()
  await f.ready(2)
  f.remove('hold')
  for(const result of await Promise.all([first.done,second.done])) {
    assert.equal(result.code,1,result.output)
    assert.match(result.output,/服务与工程回归未全部通过/)
  }
  assert.deepEqual(f.history(),['build'])
  f.remove('tests/fail.test.mjs')
  await success(f.run())
  assert.deepEqual(f.history(),['build','build','install A'])
})

test('a waiting caller recovers the dead owner’s ticket and lock',async t=>{
  const f=fixture(t)
  const first=f.run()
  await f.ready(1)
  const next=f.run()
  await f.ready(2)
  first.child.kill('SIGKILL')
  f.remove('hold')
  await first.done
  await success(next)
  assert.deepEqual(f.history(),['build','build','install A'])
})

test('only an identical verified release with a stable service can skip installation',async t=>{
  const {root,put}=fixture(t)
  const digest=inputs(root).app
  const service=()=>({pid:42})
  let probes=0
  const verify=async ()=>{probes++;return 42}
  const request={appDigest:digest,migrate:false,assertUnchanged(){
    if (digest!==inputs(root).app) throw new InputsChanged()
  }}
  assert.equal(await reuseInstalled(request,undefined,service,verify),false)
  assert.equal(await reuseInstalled(request,'old',service,verify),false)
  assert.equal(await reuseInstalled({...request,migrate:true},digest,service,verify),false)
  assert.equal(probes,0)
  assert.equal(await reuseInstalled(request,digest,service,verify),true)
  assert.equal(probes,1)
  await assert.rejects(reuseInstalled(request,digest,()=>undefined,verify),/无法确认/)
  await assert.rejects(reuseInstalled(request,digest,service,async()=>43),/无法确认/)
  await assert.rejects(reuseInstalled(request,digest,service,async()=>{throw Error('资源不一致')}),/资源不一致/)
  put('web/app.js','new')
  await assert.rejects(reuseInstalled(request,digest,service,verify),InputsChanged)
})
