import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {digest,readLocal} from '../scripts/delivery/scope.mjs'
import {syncMerged} from '../scripts/delivery/sync.mjs'

// Local-only Git history. The merged commit is a squash, with an optional
// later update, so it need not have the original PR head in its ancestry.
function sample(t,{later,conflict=false}={}) {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'forma-delivery-sync-')))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=join(tmp,'work'),remote=join(tmp,'origin.git')
  mkdirSync(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:'pipe'}).trimEnd()
  const path=name=>join(root,name),put=(name,text)=>writeFileSync(path(name),text)
  git('init','-q','-b','main')
  git('init','-q','--bare',remote)
  git('remote','add','origin',remote)
  for (const [key,value] of Object.entries({'user.name':'Fixture','user.email':'test@example.org',
    'commit.gpgsign':'false','core.filemode':'true','core.hooksPath':join(tmp,'no-hooks')})) git('config',key,value)
  mkdirSync(path('scripts'))
  const edit='scripts/edit.mjs',add='scripts/add.mjs',del='scripts/remove.mjs'
  const commit=message=>{ git('add','-A');git('commit','-qm',message);return git('rev-parse','HEAD') }
  for(const name of [edit,del,'later.txt','unrelated.txt']) put(name,'base')
  const base=commit('base')
  git('push','origin','main')
  git('switch','-qc','feature')
  const apply=()=>{
    put(edit,'feature')
    put(add,'new')
    rmSync(path(del))
  }
  apply()
  const sha=commit('delivered')
  const files=[edit,add,del].map(name=>{
    const f=readLocal(root,name)
    return {name,hash:f?.hash??null,mode:f?.mode??null}
  })
  const plan={base,files,documents:[],decisions:[]}
  const state={sha,scope:digest(JSON.stringify(files)),pushed:true}
  if (conflict) {put(edit,'changed during merge');commit('conflict resolution')}
  const mergeSha=git('commit-tree',git('rev-parse','HEAD^{tree}'),'-p',base,'-m','squashed')
  const pr={state:'merged',sha,mergeSha}
  let target=mergeSha
  if (later) {
    put(later,'later')
    commit('other')
    target=git('commit-tree',git('rev-parse','HEAD^{tree}'),'-p',mergeSha,'-m','later')
  }
  git('push',remote,target+':refs/heads/main')
  git('switch','-q','main')
  apply()
  const sync=()=>syncMerged(root,plan,state,pr,{branch:'codex/demo',stage(){},checkRepo(){}})
  const blocked=async()=>{
    const snapshot=()=>[git('rev-parse','HEAD'),git('write-tree'),git('status','--porcelain','-uall')]
    const before=snapshot()
    await assert.rejects(sync)
    assert.deepEqual(snapshot(),before)
  }
  return {git,edit,del,add,put,path,sync,blocked,state,pr,target,base}
}

test('交付的新增、修改和删除与合并内容逐字一致，更新索引不重写原稿',async t=>{
  const {git,edit,add,del,path,sync,target}=sample(t)
  const details=()=>[edit,add].map(n=>{const s=lstatSync(path(n),{bigint:true});return [s.ino,s.mtimeNs]})
  const before=details()
  assert.equal((await sync()).matched,3)
  assert.deepEqual(details(),before)
  assert.equal(git('rev-parse','HEAD'),target)
  assert.equal(git('status','--porcelain'),'')
  assert(!existsSync(path(del)))
  assert.equal((await sync()).matched,0)
})

test('远端在合并后又改其他文件，可快进干净路径并保留无关的两层修改',async t=>{
  const {git,put,sync,path,target}=sample(t,{later:'later.txt'})
  put('unrelated.txt','staged')
  git('add','unrelated.txt')
  put('unrelated.txt','working')
  put('local.txt','private')
  assert.equal((await sync()).matched,3)
  assert.equal(git('rev-parse','HEAD'),target)
  assert.equal(readFileSync(path('later.txt'),'utf8'),'later')
  assert.equal(git('show',':unrelated.txt'),'staged')
  assert.equal(readFileSync(path('unrelated.txt'),'utf8'),'working')
  assert.equal(readFileSync(path('local.txt'),'utf8'),'private')
})

test('未登记的远端变更即使与工作区同字也不能消去本地修改',async t=>{
  for(const later of ['later.txt','untracked.txt']){
    const {put,blocked,path}=sample(t,{later})
    put(later,'later')
    await blocked()
    assert.equal(readFileSync(path(later),'utf8'),'later')
  }
})

test('不同的合入结果、远端后续同路径更改、交付范围变化均停止',async t=>{
  await sample(t,{conflict:true}).blocked()
  await sample(t,{later:'scripts/edit.mjs'}).blocked()
  const f=sample(t)
  f.state.scope='altered'
  await f.blocked()
})

test('模式、类型、删除后重建、暂存删除及隐藏的改动都不能当成已交付副本',async t=>{
  const {edit,add,del,git,put,path,blocked}=sample(t)
  chmodSync(path(edit),0o755)
  await blocked()
  chmodSync(path(edit),0o644)
  rmSync(path(add))
  symlinkSync(edit.split('/')[1],path(add))
  await blocked()
  assert(lstatSync(path(add)).isSymbolicLink())
  rmSync(path(add))
  put(add,'new')
  put(del,'other work')
  await blocked()
  rmSync(path(del))
  git('update-index','--assume-unchanged',edit)
  await blocked()
  git('update-index','--no-assume-unchanged',edit)
  git('add','-u',del)
  await blocked()
})

test('存在 Git 操作、其他分支或已分叉时保留原分支和用户现场',async t=>{
  const {git,path,put,blocked,base,sync}=sample(t)
  put('.git/index.lock','other process')
  await assert.rejects(sync,/暂存区忙/)
  assert.equal(readFileSync(path('.git/index.lock'),'utf8'),'other process')
  rmSync(path('.git/index.lock'))
  put('.git/MERGE_HEAD',base+'\n')
  await blocked()
  rmSync(path('.git/MERGE_HEAD'))
  git('switch','-qc','parallel')
  await blocked()
  assert.equal(git('symbolic-ref','--short','HEAD'),'parallel')
  git('switch','-q','main')
  git('commit','--allow-empty','-qm','local')
  await blocked()
})

test('同一合并已经同步后，远端先回退再恢复同文，也保留后来出现的本地修改',async t=>{
  const {git,put,edit,sync,blocked,base,target}=sample(t)
  await sync()
  const reverted=git('commit-tree',git('rev-parse',base+'^{tree}'),'-p',target,'-m','revert')
  git('push','origin',reverted+':main')
  assert.equal((await sync()).main,reverted)
  put(edit,'feature')
  const reapply=git('commit-tree',git('rev-parse',target+'^{tree}'),'-p',reverted,'-m','reapply')
  git('push','origin',reapply+':main')
  await blocked()
})

test('命令行只在显式要求时接续等待合并，拒绝未知或重复选项',async t=>{
  const cwd=mkdtempSync(join(tmpdir(),'forma-sync-cli-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  mkdirSync(join(cwd,'delivery'))
  writeFileSync(join(cwd,'deliver.mjs'),readFileSync(new URL('../scripts/deliver.mjs',import.meta.url)))
  writeFileSync(join(cwd,'delivery/flow.mjs'),[
    'const calls=[]',
    'export async function deliver(root,{action,wait,slug}){',
    'calls.push([action,wait,slug])',
    'return {status:action==="sync"?"synced":"awaiting-approval",calls,url:"review-link",commit:"checked"}',
    '}',
  ].join('\n'))
  const run=(...args)=>{
    const {status,stdout,stderr}=spawnSync(process.execPath,['deliver.mjs',...args],{cwd,encoding:'utf8'})
    return {status,stderr,...JSON.parse(stdout)}
  }
  const watch=run('run','demo','--watch-merge','--wait')
  assert.deepEqual(watch.calls,[['run',true,'demo'],['sync',true,'demo']])
  assert.match(watch.stderr,/review-link/)
  assert.deepEqual(run('run','demo').calls,[['run',false,'demo']])
  assert.deepEqual(run('sync','demo','--wait').calls,[['sync',true,'demo']])
  for(const options of [['sync','demo','--watch-merge'],['run','demo','--wait','--wait'],['run','demo','--merge']])
    assert.equal(run(...options).status,'needs-ai')
})

test('引用锁不可用时不提前写入其他远端文件，解除阻塞后可重试',async t=>{
  const {path,put,blocked,sync,target}=sample(t,{later:'later.txt'})
  put('.git/refs/heads/main.lock','other')
  await blocked()
  assert.equal(readFileSync(path('later.txt'),'utf8'),'base')
  assert.equal(readFileSync(path('.git/refs/heads/main.lock'),'utf8'),'other')
  rmSync(path('.git/refs/heads/main.lock'))
  assert.equal((await sync()).main,target)
})

test('锁定分支期间原本干净的文件被移走，停止检出并保留并行操作',async t=>{
  const {git,base,path,put,sync}=sample(t,{later:'later.txt'})
  git('config','core.hooksPath',path('.git/hooks'))
  const hook='.git/hooks/reference-transaction'
  put(hook,[
    '#!/bin/sh',
    'while read -r old new ref; do',
    '  if [ "$1" = prepared ] && [ "$ref" = refs/heads/main ]; then mv later.txt kept.txt; fi',
    'done',
  ].join('\n'))
  chmodSync(path(hook),0o755)
  const before=git('write-tree')
  await assert.rejects(sync,/等待锁期间文件发生变化/)
  assert.equal(git('rev-parse','HEAD'),base)
  assert.equal(git('write-tree'),before)
  assert(!existsSync(path('later.txt')))
  assert.equal(readFileSync(path('kept.txt'),'utf8'),'base')
})
