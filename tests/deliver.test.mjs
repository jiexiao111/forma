import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {Library} from '../service/library.mjs'
import {Workspace} from '../service/workspace.mjs'
import {indexHeader,indexPath} from '../service/decision-index.mjs'
import {contributionHeader,contributionPath} from '../service/contribution-index.mjs'
import {agentScope,readNamedDocuments,submitDocuments} from '../service/agent-documents.mjs'
import {taskReview} from '../service/task-review.mjs'
import {deliver} from '../scripts/delivery/flow.mjs'
import {github} from '../scripts/delivery/github.mjs'
import {pushNewBranch} from '../scripts/delivery/git.mjs'
import {digest,validateNames} from '../scripts/delivery/scope.mjs'
import {verifyReceipts} from '../scripts/delivery/receipts.mjs'

// Real Forma storage and real Git including a local bare origin. Only GitHub,
// the command-line read transport and the nested regression suite are doubles.
function fixture(t,{failure}={}) {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'forma-deliver-')))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=join(tmp,'project'),home=join(tmp,'forma'),remote=join(tmp,'remote.git')
  mkdirSync(root)
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',stdio:'pipe'}).trim()
  const put=(name,body)=>{
    mkdirSync(dirname(join(root,name)),{recursive:true})
    writeFileSync(join(root,name),body)
  }
  git('init','-q','-b','main')
  git('init','-q','--bare',remote)
  for (const [key,value] of Object.entries({'user.email':'test@example.org','user.name':'Fixture',
    'commit.gpgSign':'false','core.hooksPath':join(tmp,'hooks')})) git('config',key,value)
  put('.gitignore','/build/\n')
  put(indexPath,indexHeader+'\n')
  put(contributionPath,contributionHeader+'\n')
  put('PRODUCT.md','\uFEFF甲\r\n乙')
  put('scripts/inspect.mjs',failure==='gap'?"console.log('  请复核  未找到关联文档')":'')
  put('scripts/check-docs.mjs',failure==='docs'?'process.exit(1)':failure==='warning'?"console.warn('请复核  重复段落')":
    "console.warn('请复核  docs/collaboration/关键决策.md 约 900 字，超过 600 字，请按阅读场景复核')")
  put('scripts/update-checks.mjs',"export function runRegression(){console.log('服务与工程回归通过 2/2\\nPRIVATE');"+
    (failure==='tests'?'process.exit(1)':'')+"}")
  put('scripts/update.mjs',"if (process.argv[2]!=='--check') process.exit(1)")
  put('scripts/other.mjs','other')
  git('add','.')
  git('commit','-qm','base')
  git('remote','add','origin',remote)
  git('push','origin','main')
  const base=git('rev-parse','HEAD')
  const author=randomUUID(),library=new Library(home)
  const doc=library.open({path:join(root,'PRODUCT.md')},author)
  library.select(doc,{folder:root,activeId:doc.id,members:[doc.id]})
  const w=new Workspace(library,doc),scope=agentScope(w)
  const evidence='docs/engineering/证据.md'
  const docs=['PRODUCT.md',evidence]
  const decision='example'
  submitDocuments(w,[{name:docs[0],version:doc.synced,decision,edits:[
    {before:'甲',after:'乙'},{before:'乙',after:'丙'}]},
    {name:evidence,create:true,text:'实测',decision}],[],author,{
    feature:'测试',requests:['私密原话'],cases:[{action:'尝试',expected:'可见'}],
    decisions:[{id:decision,title:'工作台',review:{expected:'写入',findings:'核对'},evidence:'实测',
      index:{key:'rule',summary:'规则',source:docs[0]},contribution:{key:'proof',summary:'验证',evidence}}]
  })
  const specDocs=readNamedDocuments(w,docs,author)
  const view={workspace:w,doc},context={documentId:doc.id,scope}
  const accept=()=>{
    const selection=taskReview(view,context,'taskreview').documents.map(({id,version,name,items})=>
      ({id,version,name,ids:items.map(p=>p.id)}))
    const result=taskReview(view,{...context,selection,decision:'accept'},'taskdecide')
    assert.equal(result.processed,3)
    assert(!result.warning)
  }
  const input={title:'自动交付测试',documents:docs,files:['scripts/change.mjs']}
  put(input.files[0],'export const ok=true')
  put('scripts/other.mjs','unrelated')
  git('add','scripts/other.mjs')
  put('other.txt','保留')
  const api={calls:0,async find(){return this.pr??null},async create({sha,branch,body}){
    this.calls++
    assert.equal(branch,'codex/demo')
    assert(!body.includes('私密原话'))
    return this.pr={number:7,url:'https://github.com/org/repo/pull/7',sha,state:'open'}
  }}
  const deps={read:()=>({scope,authorHash:digest(author),docs:specDocs}),receipts:(root,plan)=>verifyReceipts(root,plan,{home}),
    repoFor:()=>'org/repo',pulls:()=>api}
  const run=(action='run',slug='demo',signal)=>deliver(root,{action,slug,input,wait:!!signal,signal},deps)
  async function ready(){
    const result=await run('prepare')
    assert.equal(result.status,'prepared',JSON.stringify(result))
    accept()
  }
  const head=()=>git('ls-remote','origin','refs/heads/codex/demo').split('\t')[0]
  return {run,accept,api,base,head,root,remote,put,git,ready,input,specDocs,deps}
}

test('scripts/deliver.mjs 仅发布明确登记且已全部接受的内容，保留原索引、主分支和并行文件',async t=>{
  const {run,accept,api,base,head,root,git}=fixture(t)
  const prepared=await run('prepare')
  assert.equal(prepared.status,'prepared',JSON.stringify(prepared))
  const manifest=readFileSync(join(root,'.git/forma-delivery/demo.json'),'utf8')
  assert(!manifest.includes('私密原话') && !manifest.includes('甲'))
  assert.equal((await run('prepare','second')).status,'needs-ai')
  assert.equal((await run()).status,'pending')
  assert.equal(head(),'')
  accept()
  const checked=await run('check')
  assert.equal(checked.status,'checked',JSON.stringify(checked))
  assert.equal(head(),'')
  const result=await run()
  assert.equal(result.status,'awaiting-approval',JSON.stringify(result))
  assert.equal(result.commit,head())
  const replay=await run()
  assert.equal(replay.url,result.url)
  assert.deepEqual(result.results,['服务与工程回归通过 2/2'])
  assert.deepEqual(replay.results,result.results)
  assert.equal(api.calls,1)
  assert.equal(git('rev-parse','main'),base)
  assert.equal(git('ls-remote','origin','refs/heads/main').split('\t')[0],base)
  assert.equal(git('diff','--cached','--name-only'),'scripts/other.mjs')
  assert.equal(git('show',head()+':scripts/other.mjs'),'other')
  assert.equal(git('show',head()+':PRODUCT.md'),'乙\r\n丙')
  assert.equal(git('diff','--name-only',base,head()).split('\n').length,5)
  assert(existsSync(join(root,'other.txt')))
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm).length,1)
  appendFileSync(join(root,'scripts/change.mjs'),'额外改动')
  assert.equal((await run()).status,'needs-ai')
})

test('推送被拒后保留已验证提交，修复权限后重试只推同一个提交',async t=>{
  const {ready,run,remote,head,api}=fixture(t)
  await ready()
  const hook=join(remote,'hooks/pre-receive')
  writeFileSync(hook,'#!/bin/sh\necho PRIVATE >&2\nexit 1\n',{mode:0o755})
  const stopped=await run()
  assert.equal(stopped.status,'needs-ai')
  assert.equal(stopped.stage,'推送功能分支')
  assert(!JSON.stringify(stopped).includes('PRIVATE'))
  assert(stopped.commit)
  assert.equal(head(),'')
  rmSync(hook)
  assert.equal((await run()).status,'awaiting-approval')
  assert.equal(head(),stopped.commit)
  assert.equal(api.calls,1)
})

test('登记和执行都核对暂存区，拒绝混入共享文件的其他片段',async t=>{
  const {ready,run,git}=fixture(t)
  git('add','scripts/change.mjs')
  assert.equal((await run('prepare')).status,'needs-ai')
  git('restore','--staged','scripts/change.mjs')
  await ready()
  git('add','scripts/change.mjs')
  assert.equal((await run()).status,'needs-ai')
})

test('取消待审等待能释放本地锁，原登记可继续核对',async t=>{
  const {run,head}=fixture(t)
  assert.equal((await run('prepare')).status,'prepared')
  const controller=new AbortController()
  const waiting=run('run','demo',controller.signal)
  controller.abort()
  assert.match((await waiting).reason,/已取消等待/)
  assert.equal((await run('check')).status,'pending')
  assert.equal(head(),'')
})

test('等待跨过正文与回执分步保存，短暂不一致可恢复，持续异常停止',async t=>{
  const {run,deps,accept,api,head}=fixture(t)
  assert.equal((await run('prepare')).status,'prepared')
  const read=deps.receipts,signal=new AbortController().signal
  const pauses=[]
  deps.sleep=async ms=>{pauses.push(ms)}
  deps.receipts=()=>{throw Error('记录变化')}
  assert.equal((await run('run','demo',signal)).status,'needs-ai')
  assert.deepEqual(pauses,[1000])
  assert.equal(head(),'')
  let count=0
  deps.receipts=(...args)=>{
    if (++count===2) { accept(); throw Error('记录变化') }
    return read(...args)
  }
  assert.equal((await run('run','demo',signal)).status,'awaiting-approval')
  assert.deepEqual(pauses,[1000,5000,1000])
  assert.equal(api.calls,1)
})

for (const [failure,stage] of [['gap','影响分析'],['docs','文档检查'],['warning','文档检查'],['tests','回归测试']]) {
  test(stage+'失败或待判断时没有提交、推送或 PR '+failure,async t=>{
    const {ready,run,git,head,api}=fixture(t,{failure})
    await ready()
    const result=await run()
    assert.equal(result.status,'needs-ai')
    assert.equal(result.stage,stage,JSON.stringify(result))
    assert.equal(git('branch','--list','codex/demo'),'')
    assert.equal(head(),'')
    assert.equal(api.calls,0)
  })
}

test('GitHub 明确拒绝创建后修正权限，复用分支和提交，只生成一个 PR',async t=>{
  const {ready,run,api,head}=fixture(t)
  await ready()
  const create=api.create.bind(api)
  const denied=github('org/repo',{env:{GH_TOKEN:'mock'},fetchImpl:async()=>new Response('',{status:403})})
  api.create=denied.create
  const first=await run()
  assert.equal(first.status,'needs-ai')
  assert.match(first.reason,/拒绝创建/)
  assert.equal(first.commit,head())
  api.create=create
  const retry=await run()
  assert.equal(retry.status,'awaiting-approval')
  assert.equal(retry.commit,first.commit)
  assert.equal((await run()).url,retry.url)
  assert.equal(api.calls,1)
})

test('已推送后创建结果不明，只补查原 PR，不再次提交或创建',async t=>{
  const {ready,run,api,head}=fixture(t)
  await ready()
  const create=api.create.bind(api)
  api.create=async args=>{await create(args);throw Error('请求结果不明')}
  const first=await run()
  assert.equal(first.status,'needs-ai')
  assert.equal(first.commit,head())
  const pr=api.pr
  api.pr=null
  assert.equal((await run()).status,'needs-ai')
  api.pr=pr
  assert.equal((await run()).url,pr.url)
  assert.equal(api.calls,1)
})

test('其他会话的实现、索引和正文变化均停止，源文件与暂存区保持原样',async t=>{
  const {ready,run,root,head}=fixture(t)
  await ready()
  for (const file of ['scripts/change.mjs',indexPath,contributionPath,'PRODUCT.md']) {
    const path=join(root,file),prior=readFileSync(path)
    appendFileSync(path,'其他会话')
    assert.equal((await run()).status,'needs-ai')
    assert(readFileSync(path,'utf8').endsWith('其他会话'))
    writeFileSync(path,prior)
  }
  assert.equal(head(),'')
})

test('登记拒绝缺项、待判断问题和过期批次，不能通过文件清单绕过审阅',async t=>{
  const {run,input,specDocs}=fixture(t)
  const documents=input.documents
  input.documents=documents.slice(0,1)
  assert.equal((await run('prepare')).status,'needs-ai')
  input.documents=documents
  const spec=specDocs[0].pendingEdits[0].spec
  spec.review.open='需判断'
  assert.equal((await run('prepare')).status,'needs-ai')
  delete spec.review.open
  spec.casesStale=true
  assert.equal((await run('prepare')).status,'needs-ai')
  for (const f of ['docs/a.md','../other','/etc/hosts','scripts/../../other','scripts/.env','scripts/node_modules/a','scripts/test.key','.git/config'])
    assert.throws(()=>validateNames(['PRODUCT.md'],[f]))
})

test('远端 main 变化和同名分支均不覆盖',async t=>{
  const {ready,git,run,base,head,root}=fixture(t)
  await ready()
  git('push','origin','HEAD:refs/heads/codex/demo')
  assert.equal((await run()).status,'needs-ai')
  assert.equal(head(),base)
  const next=git('commit-tree',git('rev-parse','HEAD^{tree}'),'-p',base,'-m','other work')
  assert.throws(()=>pushNewBranch(root,'codex/demo',next))
  assert.equal(head(),base)
  git('push','origin',next+':refs/heads/main')
  const result=await run()
  assert.equal(result.status,'needs-ai')
  assert.match(result.reason,/main/)
})
