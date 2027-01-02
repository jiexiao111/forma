import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {CreationDenied,github,githubRepository} from './github.mjs'
import {baseline,git,pushNewBranch,remoteHeads,verifyAndCommit} from './git.mjs'
import {check,digest,indexFiles,readLocal,readPending,sealBatch,validateNames,verifyTables} from './scope.mjs'
import {verifyReceipts} from './receipts.mjs'
import {changedDocuments,requestChain,revise} from './revision.mjs'
import {recoverBatch} from './recover.mjs'
import {acceptedTree,integratedBase,publishedTree} from './predecessor.mjs'
import {syncMerged} from './sync.mjs'

const same=(a,b)=>a?.hash===b?.hash && a?.mode===b?.mode
const record=(name,file)=>({name,hash:file?.hash ?? null,mode:file?.mode ?? null})
const validSlug=s=>typeof s==='string' && /^[a-z0-9][a-z0-9-]{0,59}$/.test(s)

function repository(root) {
  return githubRepository(git(root,'remote','get-url','--all','origin'),git(root,'remote','get-url','--push','--all','origin'))
}

function prepare(root,repo,{documents,files,title,recovery,after},read,predecessor,prior) {
  validateNames(documents,files)
  check(typeof title==='string' && title===title.trim() && title.length>0 && title.length<=100 &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(title),'请提供一行公开的提交和 PR 标题。')
  const base=git(root,'rev-parse','HEAD')
  check(git(root,'rev-parse','origin/main')===base,'请先核对当前 HEAD 和 origin/main。')
  const parent=after===undefined ? null : predecessor(after,base)
  const original=name=>baseline(root,parent?.tree ?? base,name)
  const names=[...new Set([...documents,...(prior?.documents.map(d=>d.name) ?? [])])]
  if (prior) {
    validateNames(names,files)
    check(!recovery && prior.base===base && JSON.stringify(prior.after ?? null)===JSON.stringify(parent),
      '续改不能更换基线、前置交付或使用补登记。')
    for (const {name} of prior.files) {
      if (files.includes(name)) continue
      check(same(original(name),readLocal(root,name)) && !git(root,'diff','--cached','--name-only','--',name),
        '续改清单遗漏已登记的实现文件 '+name)
    }
  }
  const snapshots=new Map()
  for (const name of [...names,...files]) {
    const prev=original(name),local=readLocal(root,name)
    if (names.includes(name)) {
      if (!recovery && !prior?.documents.some(d=>d.name===name)) check(same(prev,local) || !prev && local?.bytes.length===0,'送审前正文混入了其他修改。')
    } else check(!same(prev,local),'清单含无变化的实现或测试文件。')
    snapshots.set(name,local)
  }
  const data=read(names),snapshot=name=>snapshots.get(name)
  const batch=recovery ? recoverBatch(documents,data,original,snapshot,recovery) :
    sealBatch(documents,prior ? {...data,docs:data.docs.filter(d=>documents.includes(d.document))} : data,snapshot)
  if (!recovery) {
    batch.requestHashes=requestChain(data)
    for (const doc of batch.documents) doc.basis=record(doc.name,snapshot(doc.name))
  }
  const reviewed=prior && revise(prior,batch,data,original,snapshot,name=>readLocal(root,name))
  check(!git(root,'diff','--cached','--name-only','--',...names,...files,...indexFiles(batch.decisions)),
    '清单内文件已有暂存改动，需先拆分。')
  if (!recovery) for (const name of indexFiles(batch.decisions))
    check(reviewed?.has(name) || same(original(name),readLocal(root,name)),'自动索引已有其他修改。')
  return {version:1,root,repo,base,title,...(parent && {after:parent}),...(recovery && {recovered:true}),
    ...batch,files:files.map(name=>record(name,snapshots.get(name)))}
}

function approvedFiles(root,plan,read=name=>readLocal(root,name)) {
  const fromBase=name=>baseline(root,plan.after?.tree ?? plan.base,name)
  const special=verifyTables(plan,fromBase,read)
  const files=[...plan.files,...changedDocuments(plan,fromBase).map(({name,hash,mode})=>({name,hash,mode})),...special]
  check(files.length,'本批已全部撤回，没有需要提交的变更。')
  const registered=[...plan.files,...plan.documents,...special]
  for (const file of registered)
    check(same(file,record(file.name,read(file.name))),'文件与登记内容不符 '+file.name)
  for (const file of files) {
    check(!same(file,record(file.name,fromBase(file.name))),'存在与基线相同的文件。')
  }
  check(!git(root,'diff','--cached','--name-only','--',...registered.map(f=>f.name)),'本次交付文件已有暂存改动。')
  return files
}

// Only a sealed, fully accepted direct successor can explain later table
// writes. Verify both deltas against its frozen input tree. Copy the earlier
// rows into the isolated checkout, never back into the user's working copy.
function reviewedSnapshot(root,plan,folder,key,registered,receipts) {
  const local=name=>readLocal(root,name)
  const tables=indexFiles(plan.decisions)
  try { return {files:approvedFiles(root,plan),read:local} }
  catch (error) {
    if (!tables.length) throw error
    const next=[]
    for (const name of readdirSync(folder)) {
      if (!name.endsWith('.json') || !validSlug(name.slice(0,-5))) continue
      const record=load(join(folder,name))
      if (record.after?.key===key) next.push(registered(name.slice(0,-5)))
    }
    if (next.length!==1) throw error
    const child=next[0],frozen=name=>baseline(root,child.after.tree,name)
    check(receipts(root,child)==='accepted','后续索引改动缺少整批接受回执。')
    const changed=approvedFiles(root,child)
    const shared=tables.filter(name=>changed.some(f=>f.name===name))
    if (!shared.length) throw error
    for (const field of ['index','contribution']) {
      const keys=new Set(plan.decisions.map(d=>d[field]?.key).filter(Boolean))
      check(!child.decisions.some(d=>keys.has(d[field]?.key)),'两批修改了同一索引条目。')
    }
    const read=name=>shared.includes(name)?frozen(name):local(name)
    return {files:approvedFiles(root,plan,read),read}
  }
}

function load(file) {
  check(existsSync(file) && lstatSync(file).isFile(),'没有有效的本地交付记录，请核对登记步骤。')
  try { return JSON.parse(readFileSync(file,'utf8')) }
  catch { throw Error('无法读取本地交付记录。') }
}

function save(file,value) {
  const tmp=file+'.tmp'
  writeFileSync(tmp,JSON.stringify(value)+'\n',{mode:0o600,flag:'wx'})
  renameSync(tmp,file)
}

// No API credentials, prompts, or manuscript text in the plan, PR or handoff.
// Persistent state covers the two ambiguous boundaries: push and PR creation.
export async function deliver(root,{action,slug,input,wait=false,signal},{
  read=readPending,receipts=verifyReceipts,repoFor=repository,pulls=github,stopWaiting=()=>{},sleep=delay,
}={}) {
  const report={status:'needs-ai',stage:'登记检查',completed:[]}
  const stage=name=>{ report.stage=name }
  const done=()=>{if (!report.completed.includes(report.stage)) report.completed.push(report.stage)}
  let lock,owned=false
  try {
    check(['prepare','check','run','sync'].includes(action) && validSlug(slug) &&
      (!wait || action==='run' || action==='sync'),'使用 prepare、check、run 或 sync，功能名只含小写英文、数字和短横线。')
    check(git(root,'rev-parse','--show-toplevel')===root,'请从仓库根目录运行。')
    const repo=repoFor(root),branch='codex/'+slug
    report.branch=branch
    const folder=join(git(root,'rev-parse','--absolute-git-dir'),'forma-delivery')
    mkdirSync(folder,{recursive:true,mode:0o700})
    check(lstatSync(folder).isDirectory(),'本地交付目录无效。')
    const file=join(folder,slug+'.json'),stateFile=file+'.state'
    const batchFile=plan=>join(folder,'batch-'+digest(plan.scope+'\n'+plan.group))
    const registered=name=>{
      const plan=load(join(folder,name+'.json')),reserved=load(batchFile(plan))
      check(reserved.slug===name && reserved.key===digest(JSON.stringify(plan)),'批次或交付清单已变化。')
      check(plan.version===1 && plan.root===root && plan.repo===repo && /^[a-f0-9]{40}$/.test(plan.base),'工作树、仓库或基线不符。')
      validateNames(plan.documents.map(d=>d.name),plan.files.map(f=>f.name))
      return plan
    }
    const predecessor=({slug:name,commit},base)=>{
      check(validSlug(name) && name!==slug,'请核对前置功能名。')
      const prior=registered(name)
      if (commit!==undefined) return {slug:name,commit,tree:publishedTree(root,base,name,commit,prior)}
      check(prior.base===base && receipts(root,prior)==='accepted','前置交付的基线不符或尚未全部接受。')
      return {slug:name,key:digest(JSON.stringify(prior)),tree:acceptedTree(root,prior,approvedFiles(root,prior))}
    }
    lock=file+'.lock'
    check(!existsSync(lock),'此交付正在运行或有中断遗留的锁，请先核实。')
    writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
    owned=true
    if (action==='prepare') {
      check(!existsSync(stateFile),'已有提交，请沿用原分支和 PR。')
      const prior=existsSync(file) ? registered(slug) : null
      if (prior) {
        const key=digest(JSON.stringify(prior))
        for (const name of readdirSync(folder)) {
          if (name.endsWith('.json') && validSlug(name.slice(0,-5)))
            check(load(join(folder,name)).after?.key!==key,'已有后续交付依赖此版本。')
        }
      }
      const plan=prepare(root,repo,input,read,predecessor,prior)
      if (plan.recovered) {
        check(receipts(root,plan)==='accepted','补登记需要本批完整的逐条接受回执。')
        approvedFiles(root,plan)
      } else check(receipts(root,plan)==='pending','须在送审后、接受前登记。')
      check(['HEAD','origin/main'].every(ref=>git(root,'rev-parse',ref)===plan.base),'登记期间基线已变化。')
      const reservation=batchFile(plan)
      check(!existsSync(reservation),'此 SPEC 批次已登记，请使用原功能名。')
      writeFileSync(reservation,JSON.stringify({slug,key:digest(JSON.stringify(plan))}),{flag:'wx',mode:0o600})
      try { save(file,plan) }
      catch(error) { rmSync(reservation); throw error }
      return {status:'prepared',branch,base:plan.base,documents:plan.documents.length,files:plan.files.length,
        decisions:plan.decisions.length,after:plan.after,recovered:plan.recovered,next:'node scripts/deliver.mjs run '+slug}
    }
    const plan=registered(slug),key=digest(JSON.stringify(plan))
    const snapshot=()=>reviewedSnapshot(root,plan,folder,key,registered,receipts)
    const state=existsSync(stateFile) ? load(stateFile) : {key}
    check(state.key===key,'登记内容与已验证提交不符。')
    if (plan.after) {
      report.after=plan.after
      if (state.sha) plan.base=integratedBase(root,plan,state.base)
    }
    if (state.sha) {
      report.commit=state.sha
      report.results=state.results
    }
    const api=pulls(repo,{cwd:root})
    const existing=pr=>{
      check(state.sha && pr?.state==='open' && pr.sha===state.sha && (!state.number || state.number===pr.number),
        'PR 已关闭、已合并或提交不符。')
      if (!state.number) {
        state.number=pr.number
        save(stateFile,state)
      }
      return {...report,status:'awaiting-approval',url:pr.url,number:pr.number}
    }
    // Merging changes the checkout baseline and the branch can be deleted.
    // Check the published PR before consulting mutable drafts or old refs.
    if (action==='sync' || action==='run' && state.pushed && (state.number || state.requested)) {
      stage('核对 PR 合并状态')
      check(state.pushed && state.sha,'无已推送的交付记录，sync 不会提交或发布。')
      const cancelled=pr=>({...report,status:'pending',url:pr.url,number:pr.number,reason:'已取消等待，未同步。'})
      for (;;) {
        const pr=state.number ? await api.get(branch,state.number) : await api.find(branch)
        check(pr && pr.sha===state.sha && (!state.number || pr.number===state.number),'无法核实已发布的 PR 或提交已变化。')
        if (signal?.aborted) return cancelled(pr)
        if (pr.state==='merged') {
          stopWaiting()
          report.url=pr.url
          report.number=pr.number
          const result=await syncMerged(root,plan,state,pr,{branch,stage:n=>{done();stage(n)},
            checkRepo:()=>check(repoFor(root)===repo,'远端仓库已变化。')})
          done()
          return {...report,...result}
        }
        const open=existing(pr)
        if (action==='run') break
        if (!wait) return open
        try { await sleep(30000,undefined,{signal}) }
        catch (error) { if (error.name==='AbortError') return cancelled(pr); throw error }
        if (signal?.aborted) return cancelled(pr)
      }
    }
    stage('SPEC 回执')
    let retry=false
    for (;;) {
      if (signal?.aborted) return {...report,status:'pending',reason:'已取消等待，未执行交付。'}
      try {
        const status=receipts(root,plan)
        if (status==='accepted') {
          // Forma writes the body, acceptance records and indexes in order.
          // Do not begin remote operations on a partial local snapshot.
          if (wait) snapshot()
          break
        }
        check(status==='pending','未能核实接受状态。')
        if (!wait) return {...report,status:'pending',reason:'本批还有待审建议。'}
        retry=false
      } catch (error) {
        if (!wait || retry) throw error
        retry=true
      }
      try { await sleep(retry?1000:5000,undefined,{signal}) }
      catch (error) { if (error.name!=='AbortError') throw error }
    }
    stopWaiting()
    done()
    stage('交付范围')
    if (plan.after && !state.sha) {
      const head=git(root,'rev-parse','HEAD')
      if (head===plan.base && git(root,'rev-parse','origin/main')===head) {
        snapshot()
        return {...report,status:'pending',reason:'等待前置交付 '+plan.after.slug+' 合入并同步 main。'}
      }
      check(head===git(root,'rev-parse','origin/main'),'请先核对前置交付合入后的 main。')
      if (plan.after.key) {
        const prior=registered(plan.after.slug)
        const published=load(join(folder,plan.after.slug+'.json.state'))
        check(digest(JSON.stringify(prior))===plan.after.key && published.key===plan.after.key &&
          published.pushed && /^[a-f0-9]{40}$/.test(published.sha) &&
          git(root,'merge-base',published.sha,head)===published.sha,'无法确认前置交付已合入。')
      }
      plan.base=integratedBase(root,plan,head)
    }
    const assertBase=()=>{
      check(git(root,'rev-parse','HEAD')===plan.base && repoFor(root)===repo,'工作树或远端仓库已变化。')
      if (action==='run') {
        const remote=remoteHeads(root,branch)
        check(remote.main===plan.base,'远端 main 已变化，请重新评估影响。')
        check(!remote.branch || remote.branch===state.sha,'同名远端分支已有其他提交。')
        return remote.branch
      }
    }
    const published=assertBase()
    const {files,read:readApproved}=snapshot()
    const scope=digest(JSON.stringify(files))
    const recheck=()=>{
      stage('复查交付范围')
      check(receipts(root,plan)==='accepted' && digest(JSON.stringify(snapshot().files))===scope,
        '验证期间正文或交付文件发生变化。')
      return assertBase()
    }
    done()
    const local=()=>git(root,'for-each-ref','--format=%(objectname)','refs/heads/'+branch)
    if (action==='run') {
      check(local()===(state.sha ?? ''),'同名本地分支已有其他提交或丢失。')
      check(!state.sha || scope===state.scope,'交付快照与已验证提交不同。')
      check(!state.pushed || published===state.sha,'此前已推送的分支消失或变化。')
      stage('核对已有 PR')
      const prior=await api.find(branch)
      if (prior) {
        check(published && published===state.sha,'PR 缺少对应的远端提交。')
        return existing(prior)
      }
      check(!state.requested,'未确认上次创建结果，请交给 AI 核实，禁止重复创建。')
    }
    if (!state.sha || action==='check') {
      done()
      stage('隔离快照')
      report.results=[]
      const sha=verifyAndCommit(root,plan,files,{commit:action==='run',readApproved,results:report.results,
        stage:n=>{done();stage(n)},recheck:()=>{done();recheck()}})
      if (action==='check') return {...report,status:'checked',files:files.length}
      git(root,'branch','--no-track',branch,sha)
      Object.assign(state,{sha,scope,results:report.results})
      if (plan.after) state.base=plan.base
      save(stateFile,state)
      report.commit=sha
      done()
    }
    check(scope===state.scope && local()===state.sha,'交付快照或本地提交不符。')
    const remote=recheck()
    stage('推送功能分支')
    if (!remote) {
      check(!state.pushed,'此前已推送的分支已消失。')
      pushNewBranch(root,branch,state.sha)
    }
    check(recheck()===state.sha,'远端分支与本地提交不符。')
    state.pushed=true
    save(stateFile,state)
    stage('推送功能分支')
    done()
    stage('创建 PR')
    const prior=await api.find(branch)
    if (prior) return existing(prior)
    check(recheck()===state.sha,'创建 PR 前分支已变化。')
    stage('创建 PR')
    state.requested=true
    save(stateFile,state)
    const body=['本批 SPEC 已全部接受。',plan.documents.length+' 篇正文，'+plan.decisions.length+' 项决策。',
      '已在独立工作树核对提交范围、文档、回归和贡献关联。','请复核当前提交，确认后再合入 main。'].join('\n\n')
    let pr
    try { pr=await api.create({branch,sha:state.sha,title:plan.title,body}) }
    catch (error) {
      if (error instanceof CreationDenied) {
        state.requested=false
        save(stateFile,state)
      }
      throw error
    }
    done()
    return existing(pr)
  } catch (error) {
    const reason=error.code || error instanceof TypeError || error instanceof SyntaxError ?
      '本地文件、参数或运行环境异常，请核对。' : error.message
    return {...report,reason,next:'交给 AI 核对失败阶段和已完成步骤，确认范围后再继续。'}
  } finally {
    if (owned) rmSync(lock,{force:true})
  }
}
