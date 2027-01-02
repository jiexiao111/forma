import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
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
function fixture(t,{failure,skill,next}={}) {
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
  if (next) put(next,'待测')
  const evidence='docs/engineering/证据.md'
  if (skill) {
    put(evidence,'待测')
    put(skill,'# Forma\n旧说明\n')
  }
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
  const decision='example'
  const entries=[{name:'PRODUCT.md',version:doc.synced,decision,edits:[
    {before:'甲',after:'乙'},{before:'乙',after:'丙'}]}]
  if (skill) {
    const [proof,manual]=readNamedDocuments(w,[evidence,skill],author)
    entries.push({name:evidence,version:proof.version,decision,edits:[{before:'待测',after:'实测'}]},
      {name:skill,version:manual.version,decision,edits:[{before:'旧说明',after:'新说明'}]})
  } else entries.push({name:evidence,create:true,text:'实测',decision})
  const docs=entries.map(e=>e.name)
  const spec={
    feature:'测试',requests:['私密原话'],cases:[{action:'尝试',expected:'可见'}],
    decisions:[{id:decision,title:'工作台',review:{expected:'写入',findings:'核对'},evidence:'实测',
      index:{key:'rule',summary:'规则',source:docs[0]},contribution:{key:'proof',summary:'验证',evidence}}]
  }
  submitDocuments(w,entries,[],author,spec)
  const specDocs=readNamedDocuments(w,docs,author)
  const recovery=skill && {group:specDocs[0].pendingEdits[0].spec.group,spec,
    documents:entries.map(({name,edits})=>({name,edits:edits.map(e=>({...e,decision}))}))}
  const view={workspace:w,doc},context={documentId:doc.id,scope}
  const accept=(only)=>{
    const selection=taskReview(view,context,'taskreview').documents.filter(d=>!only || only===d.name)
      .map(({id,version,name,items})=>({id,version,name,ids:items.map(p=>p.id)}))
    const result=taskReview(view,{...context,selection,decision:'accept'},'taskdecide')
    assert.equal(result.processed,only?selection.flatMap(d=>d.ids).length:skill?4:3)
    assert(!result.warning)
  }
  const input={title:'自动交付测试',documents:docs,files:['scripts/change.mjs']}
  put(input.files[0],'export const ok=true')
  put('scripts/other.mjs','unrelated')
  git('add','scripts/other.mjs')
  put('other.txt','保留')
  const api={calls:0,gets:0,async find(){return this.pr??null},async get(branch,number){
    assert.equal(branch,'codex/demo')
    assert.equal(number,7)
    this.gets++
    return this.pr
  },async create({sha,branch,body}){
    this.calls++
    assert.equal(branch,'codex/demo')
    assert(!body.includes('私密原话'))
    return this.pr={number:7,url:'https://github.com/org/repo/pull/7',sha,state:'open'}
  }}
  const deps={read:()=>({scope,authorHash:digest(author),docs:input.recovery?readNamedDocuments(w,docs,author):specDocs}),
    receipts:(root,plan)=>verifyReceipts(root,plan,{home}),
    repoFor:()=>'org/repo',pulls:()=>api}
  const run=(action='run',slug='demo',signal)=>deliver(root,{action,slug,input,wait:!!signal,signal},deps)
  async function ready(){
    const result=await run('prepare')
    assert.equal(result.status,'prepared',JSON.stringify(result))
    accept()
  }
  const head=()=>git('ls-remote','origin','refs/heads/codex/demo').split('\t')[0]
  function mergeRemote() {
    const sha=head()
    assert.equal(sha,api.pr.sha)
    const mergeSha=git('commit-tree',git('rev-parse',sha+'^{tree}'),'-p',base,'-p',sha,'-m','Merge PR #7')
    // Use the bare repository's path to leave local origin/main stale until sync.
    git('push',remote,mergeSha+':refs/heads/main',':refs/heads/codex/demo')
    assert.equal(head(),'')
    assert.equal(git('rev-parse','origin/main'),base)
    api.pr={...api.pr,state:'merged',mergeSha}
    return mergeSha
  }
  return {run,accept,api,base,head,root,remote,put,git,ready,input,specDocs,deps,mergeRemote,recovery,w,author}
}

async function published(t) {
  const f=fixture(t)
  await f.ready()
  const reply=await f.run()
  assert.equal(reply.status,'awaiting-approval',JSON.stringify(reply))
  f.put('scripts/other.mjs','并行改动')
  const state=join(f.root,'.git/forma-delivery/demo.json.state')
  assert.equal(JSON.parse(readFileSync(state,'utf8')).number,reply.number)
  return {...f,state}
}

function assertSynced({git,head,api,root},mergeSha) {
  assert.equal(git('symbolic-ref','--short','HEAD'),'main')
  assert.equal(git('rev-parse','HEAD'),mergeSha)
  assert.equal(git('rev-parse','origin/main'),mergeSha)
  assert.equal(git('ls-remote','origin','refs/heads/main').split('\t')[0],mergeSha)
  assert.equal(head(),'')
  assert.equal(api.calls,1)
  assert.equal(git('status','--porcelain','-uall'),'MM scripts/other.mjs\n?? other.txt')
  assert.equal(git('show',':scripts/other.mjs'),'unrelated')
  assert.equal(readFileSync(join(root,'scripts/other.mjs'),'utf8'),'并行改动')
  assert.equal(readFileSync(join(root,'other.txt'),'utf8'),'保留')
  assert.equal(readFileSync(join(root,'PRODUCT.md'),'utf8'),'\uFEFF乙\r\n丙')
}

test('sync 只等用户合并，编号和已交付提交匹配才同步，不依赖功能分支仍存在',async t=>{
  const f=await published(t)
  const {run,api,git,base,mergeRemote}=f
  const before=git('status','--porcelain','-uall')
  const waiting=await run('sync')
  assert.equal(waiting.status,'awaiting-approval',JSON.stringify(waiting))
  assert.equal(waiting.url,api.pr.url)
  assert.equal(git('status','--porcelain','-uall'),before)
  assert.equal(git('rev-parse','HEAD'),base)
  assert.equal(git('ls-remote','origin','refs/heads/main').split('\t')[0],base)
  let mergeSha
  const reads=api.gets
  f.deps.sleep=async()=>{
    assert(!mergeSha,'合并后不应再轮询')
    assert.equal(git('rev-parse','HEAD'),base)
    mergeSha=mergeRemote()
  }
  const result=await run('sync','demo',new AbortController().signal)
  assert.equal(result.status,'synced',JSON.stringify(result))
  assert(api.gets>=reads+2)
  assertSynced(f,mergeSha)
})

test('中止前台等待返回 pending，保留 PR 链接并释放锁，合并后可手动重试',async t=>{
  const f=await published(t)
  const {git,base,api,run}=f
  const before=git('status','--porcelain','-uall')
  const controller=new AbortController()
  const waiting=run('sync','demo',controller.signal)
  await new Promise(resolve=>setImmediate(resolve))
  controller.abort()
  const result=await waiting
  assert.equal(result.status,'pending',JSON.stringify(result))
  assert.equal(result.number,api.pr.number)
  assert.equal(result.url,api.pr.url)
  assert.equal(git('rev-parse','HEAD'),base)
  assert.equal(git('status','--porcelain','-uall'),before)
  const merged=f.mergeRemote()
  assert.equal((await run('sync')).status,'synced')
  assertSynced(f,merged)
})

test('已发布的 run 识别合并结果，重复运行不重复发布或清理新变更',async t=>{
  const f=await published(t)
  const mergeSha=f.mergeRemote()
  const result=await f.run()
  assert.equal(result.status,'synced',JSON.stringify(result))
  assertSynced(f,mergeSha)
  f.put('scripts/change.mjs','下一轮开发')
  const replay=await f.run()
  assert.equal(replay.status,'synced',JSON.stringify(replay))
  assert.equal(readFileSync(join(f.root,'scripts/change.mjs'),'utf8'),'下一轮开发')
  assert.equal(f.api.calls,1)
  assert.equal(f.git('rev-parse','HEAD'),mergeSha)
})

test('旧版交付记录缺少 PR 编号，按原分支查得唯一已合并 PR 也能同步',async t=>{
  const f=await published(t)
  const state=JSON.parse(readFileSync(f.state,'utf8'))
  delete state.number
  writeFileSync(f.state,JSON.stringify(state))
  const mergeSha=f.mergeRemote()
  let lookups=0
  f.api.find=async branch=>{
    assert.equal(branch,'codex/demo')
    lookups++
    return f.api.pr
  }
  const result=await f.run('sync')
  assert.equal(result.status,'synced',JSON.stringify(result))
  assert(lookups>0)
  assertSynced(f,mergeSha)
})

test('仅关闭、交付提交不一致或合并提交不在远端 main 时不清理',async t=>{
  const {run,api,base,mergeRemote,git}=await published(t)
  mergeRemote()
  const merged=api.pr
  const sibling=git('commit-tree',git('rev-parse',merged.sha+'^{tree}'),'-p',base,'-m','other branch')
  const files=git('status','--porcelain','-uall'),index=git('write-tree')
  for (const mismatch of [{state:'closed',mergeSha:undefined},{sha:sibling},{mergeSha:sibling}]) {
    api.pr={...merged,...mismatch}
    const result=await run('sync')
    assert.equal(result.status,'needs-ai',JSON.stringify(result))
    assert.equal(git('rev-parse','HEAD'),base)
    assert.equal(git('write-tree'),index)
    assert.equal(git('status','--porcelain','-uall'),files)
    assert.equal(api.calls,1)
  }
})

test('合并后同路径被继续编辑，或已暂存其他版本但工作树碰巧一致，均保留原状',async t=>{
  const f=await published(t)
  const {run,git,base,root,put}=f
  const mergeSha=f.mergeRemote()
  const file='PRODUCT.md',path=join(root,file),original=readFileSync(path)
  put(file,'另一会话另有修改')
  for(const staged of [false,true]){
    if(staged) {
      git('add',file)
      put(file,original)
    }
    const bytes=readFileSync(path),index=git('write-tree'),status=git('status','--porcelain','-uall')
    const result=await run('sync')
    assert.equal(result.status,'needs-ai',JSON.stringify(result))
    assert.equal(git('rev-parse','HEAD'),base)
    assert.equal(git('write-tree'),index)
    assert.deepEqual(readFileSync(path),bytes)
    assert.equal(git('status','--porcelain','-uall'),status)
  }
  git('restore','--staged','--',file)
  assert.equal((await run('sync')).status,'synced')
  assertSynced(f,mergeSha)
})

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

test('Skill 与普通文档同批登记，逐条接受后只交付登记的版本',async t=>{
  const skill='skills/forma/SKILL.md'
  const {root,git,run,head,input,accept}=fixture(t,{skill})
  const result=await run('prepare')
  assert.equal(result.status,'prepared',JSON.stringify(result))
  const plan=JSON.parse(readFileSync(join(root,'.git/forma-delivery/demo.json'),'utf8'))
  assert.deepEqual(plan.documents.map(d=>d.name),input.documents)
  assert.equal(plan.documents.find(d=>d.name===skill).edits.length,1)
  assert.equal((await run('prepare','repeat')).status,'needs-ai')
  assert.equal((await run()).status,'pending')
  assert.equal(head(),'')
  accept()
  const delivered=await run()
  assert.equal(delivered.status,'awaiting-approval',JSON.stringify(delivered))
  assert.equal(git('show',head()+':'+skill),'# Forma\n新说明')
  assert.equal(git('show',head()+':PRODUCT.md'),'乙\r\n丙')
  assert.equal(git('show',head()+':docs/engineering/证据.md'),'实测')
})

test('Skill 文档限规范入口，拒绝越界、符号链接和混入实现清单',async t=>{
  const skill='skills/forma/SKILL.md'
  validateNames(['skills/forma-test2/SKILL.md','skills/'+'a'.repeat(64)+'/SKILL.md'],[])
  for (const name of ['skills/SKILL.md','skills/forma/README.md','skills/forma/skill.md',
    'skills/forma/references/SKILL.md','skills/../SKILL.md','skills/.hidden/SKILL.md',
    'skills/node_modules/SKILL.md','skills/assets/SKILL.md','skills/a--b/SKILL.md',
    'skills/'+'a'.repeat(65)+'/SKILL.md','skills/forma\\SKILL.md','/skills/forma/SKILL.md'])
    assert.throws(()=>validateNames([name],[]),/越界/,name)
  assert.throws(()=>validateNames([skill,skill],[]),/重复/)
  assert.throws(()=>validateNames(['PRODUCT.md'],[skill]),/越界/)
  const {root,run,head}=fixture(t,{skill})
  const dir=join(root,'skills/forma')
  renameSync(dir,dir+'-original')
  symlinkSync('forma-original',dir)
  const result=await run('prepare')
  assert.equal(result.status,'needs-ai')
  assert.match(result.reason,/符号链接/)
  assert.equal(head(),'')
})

test('恢复登记重放原送审稿、核对真实接受编号，混合 Skill 正文只交付一次',async t=>{
  const skill='skills/forma/SKILL.md'
  const {input,run,recovery,specDocs,accept,root,git,head,api}=fixture(t,{skill})
  accept()
  assert.equal((await run('prepare')).status,'needs-ai')
  input.recovery=recovery
  const result=await run('prepare')
  assert.equal(result.status,'prepared',JSON.stringify(result))
  assert.equal(head(),'')
  const manifest=readFileSync(join(root,'.git/forma-delivery/demo.json'),'utf8')
  assert(!manifest.includes('私密原话') && !manifest.includes('旧说明'))
  const plan=JSON.parse(manifest)
  assert.equal(plan.group,recovery.group)
  assert.deepEqual(plan.documents.map(d=>d.edits.map(e=>e.id).sort()),
    specDocs.map(d=>d.pendingEdits.map(e=>e.id).sort()))
  assert.equal((await run('prepare','duplicate')).status,'needs-ai')
  const delivered=await run()
  assert.equal(delivered.status,'awaiting-approval',JSON.stringify(delivered))
  assert.equal(git('show',head()+':'+skill),'# Forma\n新说明')
  assert.equal(git('show',head()+':PRODUCT.md'),'乙\r\n丙')
  assert.equal(api.calls,1)
})

test('恢复登记不能替代待审登记，部分接受也不能恢复',async t=>{
  const skill='skills/forma/SKILL.md'
  const {input,recovery,run,accept,head}=fixture(t,{skill})
  input.recovery=recovery
  assert.equal((await run('prepare')).status,'needs-ai')
  accept(skill)
  assert.equal((await run('prepare')).status,'needs-ai')
  assert.equal(head(),'')
})

test('恢复登记拒绝缺失或改写的送审稿、与本地回执不符的编号和额外索引改动',async t=>{
  const {input,recovery,run,accept,root,deps,put,head}=fixture(t,{skill:'skills/forma/SKILL.md'})
  accept()
  input.recovery={...recovery,documents:recovery.documents.slice(0,-1)}
  assert.equal((await run('prepare')).status,'needs-ai')
  input.recovery=structuredClone(recovery)
  input.recovery.documents.at(-1).edits[0].after='另一份稿件'
  assert.equal((await run('prepare')).status,'needs-ai')
  input.recovery=recovery
  const read=deps.read
  for (const ids of [[],[randomUUID()]]) {
    deps.read=()=>{
      const result=structuredClone(read())
      result.docs.at(-1).specOrigins[0].acceptedIds=ids
      return result
    }
    assert.equal((await run('prepare')).status,'needs-ai')
  }
  deps.read=read
  for (const path of [indexPath,contributionPath]) {
    const previous=readFileSync(join(root,path))
    appendFileSync(join(root,path),'\n其他批次的改动\n')
    assert.equal((await run('prepare')).status,'needs-ai')
    put(path,previous)
  }
  assert.equal(head(),'')
  assert.equal((await run('prepare')).status,'prepared')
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

// Simulate a separately registered PR that started from the same ancestor.
// Only the fixture's bare repository and index participate.
function previous(f) {
  const {git,base,root,input}=f
  const folder=join(root,'.git','forma-delivery')
  mkdirSync(folder)
  const initial=readFileSync(join(root,'PRODUCT.md'))
  f.put('PRODUCT.md','原先的一篇文档')
  git('add','PRODUCT.md')
  const origin=git('commit-tree',git('write-tree'),'-p',base,'-m','ancestor')
  f.put('PRODUCT.md',initial)
  git('add','PRODUCT.md')
  const tip=git('commit-tree',git('write-tree'),'-p',origin,'-m','earlier PR')
  const plan={version:1,root,repo:'org/repo',base:origin,scope:'prior',group:'original',decisions:[],
    documents:[{name:'PRODUCT.md',hash:digest(initial),mode:'100644'}],files:[]}
  const main=git('commit-tree',git('rev-parse',origin+'^{tree}'),'-p',origin,'-m','main advances')
  git('push','origin',tip+':refs/heads/codex/prior',main+':refs/heads/main')
  git('update-ref','HEAD',main,base)
  git('read-tree',main)
  const save=()=>{
    const key=digest(JSON.stringify(plan))
    writeFileSync(join(folder,'prior.json'),JSON.stringify(plan))
    writeFileSync(join(folder,'batch-'+digest(plan.scope+'\n'+plan.group)),JSON.stringify({slug:'prior',key}))
  }
  save()
  input.after={slug:'prior',commit:tip}
  return {tip,main,plan,save}
}

test('前置 PR 未合入只登记，实际合入后以 main 为父提交且清单不重复前置改动',async t=>{
  const f=fixture(t),{tip,main}=previous(f)
  const {run,git,head,accept,api}=f
  const prepared=await run('prepare')
  assert.equal(prepared.status,'prepared',JSON.stringify(prepared))
  assert.equal(prepared.base,main)
  assert.equal(prepared.after.tree,git('rev-parse',tip+'^{tree}'))
  accept()
  assert.equal((await run()).status,'pending')
  assert.equal(head(),'')
  assert.equal(api.calls,0)
  const merge=git('commit-tree',prepared.after.tree,'-p',main,'-p',tip,'-m','merge predecessor')
  git('push','origin',merge+':refs/heads/main')
  git('update-ref','HEAD',merge,main)
  git('read-tree',merge)
  const result=await run()
  assert.equal(result.status,'awaiting-approval',JSON.stringify(result))
  assert.equal(git('rev-parse',head()+'^'),merge)
  assert.equal((await run()).status,'awaiting-approval')
  assert.equal(api.calls,1)
})

test('前置清单、提交、合并历史和实际内容均须匹配，不放宽普通登记基线',async t=>{
  const f=fixture(t),{tip,main,plan,save}=previous(f)
  const {input,run,git,accept,head}=f
  for (const after of [{slug:'../prior'},{slug:'prior',commit:main},{slug:'prior',commit:'bad'}]) {
    input.after=after
    assert.equal((await run('prepare')).status,'needs-ai')
  }
  input.after={slug:'prior',commit:tip}
  const hash=plan.documents[0].hash
  plan.documents[0].hash=digest('different')
  save()
  assert.equal((await run('prepare')).status,'needs-ai')
  plan.documents[0].hash=hash
  save()
  const result=await run('prepare')
  assert.equal(result.status,'prepared',JSON.stringify(result))
  accept()
  const fake=git('commit-tree',result.after.tree,'-p',main,'-m','similar content only')
  const changed=git('commit-tree',git('rev-parse',main+'^{tree}'),'-p',fake,'-p',tip,'-m','changed result')
  for (const sha of [fake,changed]) {
    git('push','origin',sha+':refs/heads/main')
    git('update-ref','HEAD',sha)
    assert.equal((await run()).status,'needs-ai')
    assert.equal(head(),'')
  }
})

test('两条分支追加不同索引时按键合并，同键改写和正文冲突停止',async t=>{
  const {publishedTree}=await import('../scripts/delivery/predecessor.mjs')
  const {base,git,root,put}=fixture(t)
  const row=(key,label)=>'| 2027-01-01 | 现行 | ['+label+'](../../PRODUCT.md "'+key+'") |\n'
  const entry={key:'rule',summary:'前置规则',source:'PRODUCT.md',status:'现行'}
  const plan={base,decisions:[{index:entry}],files:[],
    documents:[{name:'PRODUCT.md',hash:digest('已审'),mode:'100644'}]}
  const commit=(key,label,body)=>{
    put(indexPath,indexHeader+'\n'+row(key,label))
    put('PRODUCT.md',body)
    git('add',indexPath,'PRODUCT.md')
    return git('commit-tree',git('write-tree'),'-p',base,'-m',label)
  }
  git('read-tree',base)
  const tip=commit('rule','前置规则','已审')
  git('push','origin',tip+':refs/heads/codex/prior')
  const project=main=>publishedTree(root,main,'prior',tip,plan)
  const original='\uFEFF甲\r\n乙'
  const main=commit('latest','主线规则',original),before=git('write-tree')
  const result=project(main)
  assert.equal(git('show',result+':'+indexPath),indexHeader+'\n'+row('latest','主线规则')+row('rule','前置规则').trim())
  assert.equal(git('write-tree'),before)
  assert.throws(()=>project(commit('rule','其他规则',original)),/同一索引/)
  assert.throws(()=>project(commit('latest','主线规则','另一份原文')),/冲突/)
})

test('本地前置批次须收齐真实接受回执，只投影已登记的内容',async t=>{
  const {root,git,run,input,accept,put}=fixture(t,{skill:'skills/forma/SKILL.md'})
  assert.equal((await run('prepare','earlier')).status,'prepared')
  input.after={slug:'earlier'}
  assert.match((await run('prepare')).reason,/尚未全部接受/)
  accept()
  const {acceptedTree}=await import('../scripts/delivery/predecessor.mjs')
  const prior=JSON.parse(readFileSync(join(root,'.git/forma-delivery/earlier.json')))
  const tree=acceptedTree(root,prior,[...prior.documents,...prior.files])
  assert.equal(git('show',tree+':scripts/other.mjs'),'other')
  assert.equal(git('show',tree+':skills/forma/SKILL.md'),'# Forma\n新说明')
  assert.match((await run('prepare')).reason,/清单含无变化/)
  put(input.files[0],'手工修改')
  assert.match((await run('prepare')).reason,/登记内容不符/)
})

test('本地两批均接受后只提交前批的索引，缺少后批登记或索引串改时停止',async t=>{
  const next='docs/engineering/后续验证.md'
  const {root,run,git,ready,accept,put,head,api,w,author,deps,mergeRemote,base}=fixture(t,{next})
  await ready()
  const tables=[indexPath,contributionPath]
  const current=name=>readFileSync(join(root,name),'utf8')
  const first=tables.map(current)
  const [{version}]=readNamedDocuments(w,[next],author)
  submitDocuments(w,[{name:next,version,decision:'second',edits:[{before:'待测',after:'验证完成'}]}],[],author,{
    feature:'后续验证',requests:['登记下一批'],cases:[{action:'核对',expected:'单独交付'}],
    decisions:[{id:'second',title:'后续交付',review:{expected:'隔离',findings:'已验证'},evidence:'实测',
      index:{key:'second-rule',summary:'后批规则',source:next},
      contribution:{key:'second-proof',summary:'后批验证',evidence:next}}]
  })
  const input={title:'后续交付',documents:[next],files:[],after:{slug:'demo'}}
  const prepared=await deliver(root,{action:'prepare',slug:'second',input},{
    ...deps,read:names=>({...deps.read(),docs:readNamedDocuments(w,names,author)})
  })
  assert.equal(prepared.status,'prepared',JSON.stringify(prepared))
  accept(next)
  assert.equal((await run('run','second')).status,'pending')
  const both=tables.map(current)
  for (const text of both) assert.match(text,/后批/)
  const blocked=async()=>{
    const result=await run()
    assert.equal(result.status,'needs-ai',JSON.stringify(result))
    assert.equal(head(),'')
    assert.equal(api.calls,0)
  }
  const file=join(root,'.git/forma-delivery/second.json')
  renameSync(file,file+'.saved')
  try { await blocked() } finally { renameSync(file+'.saved',file) }
  for (const [i,name] of tables.entries()) {
    put(name,both[i].replace('后批','串改'))
    await blocked()
    put(name,both[i])
  }
  appendFileSync(join(root,indexPath),'| 2027-01-01 | 现行 | [未登记](../../PRODUCT.md "unrelated") |\n')
  await blocked()
  put(indexPath,both[0])
  const result=await run()
  assert.equal(result.status,'awaiting-approval',JSON.stringify(result))
  assert.equal(git('rev-parse',head()+'^{tree}'),prepared.after.tree)
  assert.deepEqual(tables.map(name=>git('show',head()+':'+name)),first.map(text=>text.trim()))
  assert.deepEqual(tables.map(current),both)
  assert.equal(git('show',head()+':'+next),'待测')
  assert.equal(current(next),'验证完成')
  const merge=mergeRemote()
  git('fetch','origin','main')
  git('update-ref','HEAD',merge,base)
  git('read-tree',merge)
  const verified=await run('check','second')
  assert.equal(verified.status,'checked',JSON.stringify(verified))
  assert.equal(verified.files,3)
  assert.deepEqual(tables.map(current),both)
})

test('同一功能多轮登记，只交付最后接受的代码和文档，保留已接受的其他篇',async t=>{
  const f=fixture(t)
  await f.ready()
  const {run,input,w,author,put,git,head}=f
  const name='PRODUCT.md'
  const read=names=>readNamedDocuments(w,names,author)
  f.deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:read(names)})
  input.documents=[name]
  const requests=['私密原话']
  for (const [before,after] of [['丙','丁'],['丁','戊']]) {
    requests.push(after)
    const [{version}]=read([name])
    submitDocuments(w,[{name,version,decision:'example',edits:[{before,after}]}],[],author,{
      feature:'后续改稿',requests:[...requests],cases:[{action:'试用',expected:'更新'}],
      decisions:[{id:'example',title:'工作台',review:{expected:'写入',findings:'已核对'}}]
    })
    put(input.files[0],after)
    const prepared=await run('prepare')
    assert.equal(prepared.status,'prepared',JSON.stringify(prepared))
    assert.equal((await run('prepare')).status,'needs-ai')
    assert.equal((await run()).status,'pending')
    assert.equal(head(),'')
    f.accept(name)
  }
  put(input.files[0],'未审核')
  assert.equal((await run()).status,'needs-ai')
  put(input.files[0],'戊')
  const result=await run()
  assert.equal(result.status,'awaiting-approval',JSON.stringify(result))
  assert.equal(git('show',head()+':PRODUCT.md'),'乙\r\n戊')
  assert.equal(git('show',head()+':docs/engineering/证据.md'),'实测')
  assert.equal(git('show',head()+':'+input.files[0]),'戊')
  assert.equal((await run('prepare')).status,'needs-ai')
})

test('待审期间继续改稿，旧版未接受内容不计入最终回执',async t=>{
  const f=fixture(t,{skill:'skills/forma/SKILL.md'})
  const {run,w,author,input,recovery,put,accept,git,head}=f
  assert.equal((await run('prepare')).status,'prepared')
  const read=names=>readNamedDocuments(w,names,author)
  f.deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:read(names)})
  const entries=read(input.documents).map(({document:name,version,pendingEdits})=>({
    name,version,decision:'example',edits:pendingEdits.map(({id,after})=>({
      pendingId:id,before:after,after:after+'新版'
    }))
  }))
  submitDocuments(w,entries,[],author,{...recovery.spec,requests:['私密原话','再改一次']})
  put(input.files[0],'最终实现')
  const prepared=await run('prepare')
  assert.equal(prepared.status,'prepared',JSON.stringify(prepared))
  assert.equal((await run()).status,'pending')
  accept()
  const reply=await run()
  assert.equal(reply.status,'awaiting-approval',JSON.stringify(reply))
  assert.equal(git('show',head()+':PRODUCT.md'),'乙新版\r\n丙新版')
  assert.equal(git('show',head()+':'+input.files[0]),'最终实现')
})

test('不允许用同名功能覆盖另一项需求或沿用不同会话的登记',async t=>{
  const {run,w,author,input,deps,ready,root}=fixture(t)
  await ready()
  const file=join(root,'.git/forma-delivery/demo.json')
  const original=readFileSync(file,'utf8')
  input.documents=['PRODUCT.md']
  const [{version}]=readNamedDocuments(w,input.documents,author)
  submitDocuments(w,[{name:'PRODUCT.md',version,decision:'example',edits:[{before:'丙',after:'其他'}]}],[],author,{
    feature:'相同编号',requests:['另一项需求'],cases:[{action:'测试',expected:'结果'}],
    decisions:[{id:'example',title:'工作台',review:{expected:'写入',findings:'已核对'}}]
  })
  deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:readNamedDocuments(w,names,author)})
  assert.match((await run('prepare')).reason,/原需求/)
  const read=deps.read
  deps.read=names=>({...read(names),authorHash:digest('不同会话')})
  assert.match((await run('prepare')).reason,/原会话/)
  assert.equal(readFileSync(file,'utf8'),original)
})

test('前轮只有部分文档接受，续改不能丢弃未完成的回执或改写原登记',async t=>{
  const {run,accept,input,root,w,author,deps}=fixture(t)
  assert.equal((await run('prepare')).status,'prepared')
  const file=join(root,'.git/forma-delivery/demo.json')
  const original=readFileSync(file,'utf8')
  accept('PRODUCT.md')
  input.documents=['PRODUCT.md']
  const [{version}]=readNamedDocuments(w,input.documents,author)
  submitDocuments(w,[{name:'PRODUCT.md',version,decision:'example',edits:[{before:'丙',after:'丁'}]}],[],author,{
    feature:'续改',requests:['私密原话','再改一次'],cases:[{action:'测试',expected:'结果'}],
    decisions:[{id:'example',title:'工作台',review:{expected:'写入',findings:'核对'}}]
  })
  deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:readNamedDocuments(w,names,author)})
  assert.match((await run('prepare')).reason,/部分文档/)
  assert.equal(readFileSync(file,'utf8'),original)
})

test('续改只能移除已恢复基线的实现文件，保留未改的已接受文档',async t=>{
  const {run,accept,input,root,w,author,deps,ready,git,head,put}=fixture(t)
  // Keep an implementation for the first round's accepted contribution.
  input.files.push('scripts/withdrawn.mjs')
  put('scripts/withdrawn.mjs','temporary')
  await ready()
  const name='PRODUCT.md'
  const [{version}]=readNamedDocuments(w,[name],author)
  submitDocuments(w,[{name,version,decision:'example',edits:[{before:'丙',after:'最终'}]}],[],author,{
    feature:'续改',requests:['私密原话','撤回一个文件'],cases:[{action:'核对',expected:'保留其余文件'}],
    decisions:[{id:'example',title:'工作台',review:{expected:'写入',findings:'核对'}}]
  })
  deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:readNamedDocuments(w,names,author).reverse()})
  input.documents=[name]
  const file=input.files.pop()
  assert.match((await run('prepare')).reason,/遗漏已登记/)
  rmSync(join(root,file))
  assert.equal((await run('prepare')).status,'prepared')
  accept(name)
  const result=await run()
  assert.equal(result.status,'awaiting-approval',JSON.stringify(result))
  assert.equal(git('ls-tree',head(),'--',file),'')
  assert.equal(git('show',head()+':PRODUCT.md'),'乙\r\n最终')
})

test('续改把已接受的文档恢复基线，仍核对正文但不提交该篇，合并后可同步',async t=>{
  const {run,accept,input,w,author,deps,ready,git,head,mergeRemote,put}=fixture(t)
  await ready()
  const name='PRODUCT.md'
  const [{version}]=readNamedDocuments(w,[name],author)
  submitDocuments(w,[{name,version,decision:'example',edits:[{before:'乙\n丙',after:'甲\n乙'}]}],[],author,{
    feature:'续改',requests:['私密原话','撤回产品说明'],cases:[{action:'检查',expected:'产品说明不变'}],
    decisions:[{id:'example',title:'工作台',review:{expected:'恢复原文',findings:'核对'}}]
  })
  deps.read=names=>({scope:agentScope(w),authorHash:digest(author),docs:readNamedDocuments(w,names,author)})
  input.documents=[name]
  assert.equal((await run('prepare')).status,'prepared')
  accept(name)
  put(name,'未审改动')
  assert.equal((await run()).status,'needs-ai')
  put(name,'\uFEFF甲\r\n乙')
  const reply=await run()
  assert.equal(reply.status,'awaiting-approval',JSON.stringify(reply))
  assert.equal(git('diff','--name-only','HEAD',head(),'--',name),'')
  const sha=mergeRemote()
  const sync=await run('sync')
  assert.equal(git('rev-parse','HEAD'),sha,JSON.stringify(sync))
})
