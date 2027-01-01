import {existsSync,lstatSync,mkdirSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {CreationDenied,github,githubRepository} from './github.mjs'
import {baseline,git,pushNewBranch,remoteHeads,verifyAndCommit} from './git.mjs'
import {check,digest,indexFiles,readLocal,readPending,sealBatch,validateNames,verifyTables} from './scope.mjs'
import {verifyReceipts} from './receipts.mjs'
import {syncMerged} from './sync.mjs'

const same=(a,b)=>a?.hash===b?.hash && a?.mode===b?.mode
const record=(name,file)=>({name,hash:file?.hash ?? null,mode:file?.mode ?? null})

function repository(root) {
  return githubRepository(git(root,'remote','get-url','--all','origin'),git(root,'remote','get-url','--push','--all','origin'))
}

function prepare(root,repo,{documents,files,title},read) {
  validateNames(documents,files)
  check(typeof title==='string' && title===title.trim() && title.length>0 && title.length<=100 &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(title),'请提供一行公开的提交和 PR 标题。')
  const base=git(root,'rev-parse','HEAD')
  check(git(root,'rev-parse','origin/main')===base,'请先核对当前 HEAD 和 origin/main。')
  const original=name=>baseline(root,base,name)
  const snapshots=new Map()
  for (const name of [...documents,...files]) {
    const prev=original(name),local=readLocal(root,name)
    if (documents.includes(name)) {
      check(same(prev,local) || !prev && local?.bytes.length===0,'送审前正文混入了其他修改。')
    } else check(!same(prev,local),'清单含无变化的实现或测试文件。')
    snapshots.set(name,local)
  }
  const batch=sealBatch(documents,read(documents),name=>snapshots.get(name))
  check(!git(root,'diff','--cached','--name-only','--',...documents,...files,...indexFiles(batch.decisions)),
    '清单内文件已有暂存改动，需先拆分。')
  for (const name of indexFiles(batch.decisions))
    check(same(original(name),readLocal(root,name)),'自动索引已有其他修改。')
  return {version:1,root,repo,base,title,...batch,files:files.map(name=>record(name,snapshots.get(name)))}
}

function approvedFiles(root,plan) {
  const fromBase=name=>baseline(root,plan.base,name)
  const special=verifyTables(plan,fromBase,name=>readLocal(root,name))
  const files=[...plan.files,...plan.documents.map(({name,hash,mode})=>({name,hash,mode})),...special]
  for (const file of files) {
    check(same(file,record(file.name,readLocal(root,file.name))),'文件与登记内容不符 '+file.name)
    check(!same(file,record(file.name,fromBase(file.name))),'存在与基线相同的文件。')
  }
  check(!git(root,'diff','--cached','--name-only','--',...files.map(f=>f.name)),'本次交付文件已有暂存改动。')
  return files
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
    check(['prepare','check','run','sync'].includes(action) && typeof slug==='string' && /^[a-z0-9][a-z0-9-]{0,59}$/.test(slug) &&
      (!wait || action==='run' || action==='sync'),'使用 prepare、check、run 或 sync，功能名只含小写英文、数字和短横线。')
    check(git(root,'rev-parse','--show-toplevel')===root,'请从仓库根目录运行。')
    const repo=repoFor(root),branch='codex/'+slug
    report.branch=branch
    const folder=join(git(root,'rev-parse','--absolute-git-dir'),'forma-delivery')
    mkdirSync(folder,{recursive:true,mode:0o700})
    check(lstatSync(folder).isDirectory(),'本地交付目录无效。')
    const file=join(folder,slug+'.json'),stateFile=file+'.state'
    const batchFile=plan=>join(folder,'batch-'+digest(plan.scope+'\n'+plan.group))
    lock=file+'.lock'
    check(!existsSync(lock),'此交付正在运行或有中断遗留的锁，请先核实。')
    writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600})
    owned=true
    if (action==='prepare') {
      check(!existsSync(file) && !existsSync(stateFile),'此功能名已登记，请核对已有交付。')
      const plan=prepare(root,repo,input,read)
      check(receipts(root,plan)==='pending','须在送审后、接受前登记。')
      const reservation=batchFile(plan)
      check(!existsSync(reservation),'此 SPEC 批次已登记，请使用原功能名。')
      writeFileSync(reservation,JSON.stringify({slug,key:digest(JSON.stringify(plan))}),{flag:'wx',mode:0o600})
      try { save(file,plan) }
      catch(error) { rmSync(reservation); throw error }
      return {status:'prepared',branch,base:plan.base,documents:plan.documents.length,files:plan.files.length,
        decisions:plan.decisions.length,next:'node scripts/deliver.mjs run '+slug}
    }
    const plan=load(file),key=digest(JSON.stringify(plan))
    const reserved=load(batchFile(plan))
    check(reserved.slug===slug && reserved.key===key,'批次或交付清单已变化。')
    check(plan.version===1 && plan.root===root && plan.repo===repo && /^[a-f0-9]{40}$/.test(plan.base),'工作树、仓库或基线不符。')
    validateNames(plan.documents.map(d=>d.name),plan.files.map(f=>f.name))
    const state=existsSync(stateFile) ? load(stateFile) : {key}
    check(state.key===key,'登记内容与已验证提交不符。')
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
          if (wait) approvedFiles(root,plan)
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
    const files=approvedFiles(root,plan)
    const scope=digest(JSON.stringify(files))
    const recheck=()=>{
      stage('复查交付范围')
      check(receipts(root,plan)==='accepted' && digest(JSON.stringify(approvedFiles(root,plan)))===scope,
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
      const sha=verifyAndCommit(root,plan,files,{commit:action==='run',results:report.results,
        stage:n=>{done();stage(n)},recheck:()=>{done();recheck()}})
      if (action==='check') return {...report,status:'checked',files:files.length}
      git(root,'branch','--no-track',branch,sha)
      Object.assign(state,{sha,scope,results:report.results})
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
