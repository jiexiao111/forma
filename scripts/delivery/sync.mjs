import {closeSync,existsSync,lstatSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {advanceMain,baseline,git,remoteHeads,runGit} from './git.mjs'
import {check,digest,readLocal,verifyTables} from './scope.mjs'
import {changedDocuments} from './revision.mjs'

const oid=value=>typeof value==='string' && /^[a-f0-9]{40}$/.test(value)
const same=(a,b)=>a?.mode===b?.mode && a?.hash===b?.hash
const changed=(root,from,to)=>git(root,'diff','--no-renames','--name-only','-z',from,to,'--').split('\0').filter(Boolean)

// Reconstruct the previously checked scope from Git, not from the now mutable
// working tree or Forma history. This also covers v1 deliveries without a PR number.
function delivered(root,plan,state,merge) {
  const {sha}=state
  check(git(root,'rev-parse',sha+'^')===plan.base,'交付提交不属于登记基线。')
  const files=[...plan.files,...changedDocuments(plan,n=>baseline(root,plan.base,n)).map(({name,hash,mode})=>({name,hash,mode})),
    ...verifyTables(plan,n=>baseline(root,plan.base,n),n=>baseline(root,sha,n))]
  const names=changed(root,plan.base,sha)
  check(digest(JSON.stringify(files))===state.scope && files.length===names.length,'提交范围与交付记录不符。')
  for (const {name,hash,mode} of files) {
    const entry=baseline(root,sha,name)
    check(names.includes(name) && (entry?.hash??null)===hash && (entry?.mode??null)===mode &&
      same(entry,baseline(root,merge,name)),'合并结果与已交付版本不同 '+name)
  }
  return new Set(names)
}

function requireMain(root,dir,head) {
  check(git(root,'symbolic-ref','--quiet','HEAD')==='refs/heads/main' && git(root,'rev-parse','HEAD')===head,
    '请在原工作树的 main 上同步，不自动切换分支。')
  for (const marker of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','REBASE_HEAD','rebase-merge','rebase-apply','sequencer','BISECT_START'])
    check(!existsSync(join(dir,marker)),'有未结束的 Git 操作，请先处理。')
  check(!git(root,'ls-files','--unmerged'),'暂存区还有未解决的冲突。')
}

// Match all three layers separately. A matching disk file does not grant
// permission to discard a staged edit. Never absorb edits outside this PR.
function classify(root,head,target,plan,scope,paths) {
  const matches=[],observed=new Map()
  for (const name of paths) {
    check(!/[\u0000-\u001f\ufffd]/u.test(name) && !name.split('/').some(p=>!p||p==='.'||p==='..'||p.toLowerCase()==='.git'),
      '无法安全核对远端路径。')
    const base=baseline(root,head,name)
    const old=git(root,'ls-tree','-z',head,'--',name)
    const staged=git(root,'ls-files','-v','--stage','-z','--',name)
    check(staged===(old?'H '+old.replace(' blob ',' ').replace('\t',' 0\t'):''),
      '同步路径已有暂存修改或特殊索引标记 '+name)
    const local=readLocal(root,name),next=baseline(root,target,name)
    observed.set(name,local && {hash:local.hash,mode:local.mode})
    if (same(local,base)) continue
    check(scope.has(name) && same(base,baseline(root,plan.base,name)) &&
      same(local,next) && same(next,baseline(root,plan.sha,name)),
      '本地或远端有其他改动，保留现场 '+name)
    matches.push(name)
  }
  return {matches,observed}
}

async function fastForward(root,dir,head,target,plan,scope) {
  const index=join(dir,'index'),lock=index+'.lock'
  check(lstatSync(index).isFile() && !existsSync(lock),'Git 暂存区忙或不可用，请稍后重试。')
  const paths=changed(root,head,target)
  // Use the Git index lock as a private copy. Failed preflight leaves the
  // original index untouched. Other Git writers cannot race the promotion.
  const fd=openSync(lock,'wx',lstatSync(index).mode & 0o777)
  const temp=(...args)=>runGit(root,args,{index:lock})
  let advanced=false
  try {
    try { writeFileSync(fd,readFileSync(index)) } finally { closeSync(fd) }
    requireMain(root,dir,head)
    const {matches,observed}=classify(root,head,target,plan,scope,paths)
    const needsCheckout=matches.length!==paths.length
    if (!needsCheckout) {
      // Normal delivery: every incoming path is already on disk. No checkout.
      temp('read-tree','-i','-m',head,target)
    } else {
      // Only the proven duplicates may bypass Git's overwrite protection.
      if (matches.length) temp('restore','--staged','--source='+target,'--',...matches)
      const clean=paths.filter(n=>!matches.includes(n) && observed.get(n))
      if (clean.length) temp('add','--refresh','--',...clean)
      temp('read-tree','-n','-u','-m',head,target)
    }
    await advanceMain(root,head,target,()=>{
      requireMain(root,dir,head)
      if (needsCheckout) {
        // A writer can edit or delete a file while Git is obtaining ref locks.
        // In particular, a two-tree checkout may restore a missing tracked file.
        for (const [name,expected] of observed)
          check(same(readLocal(root,name),expected),'等待锁期间文件发生变化 '+name)
        temp('read-tree','-u','-m',head,target)
      }
      for (const name of paths)
        check(same(readLocal(root,name),baseline(root,target,name)),'同步期间文件发生变化 '+name)
    })
    advanced=true
    renameSync(lock,index)
    return matches.length
  } catch (error) {
    if (advanced) throw Error('本地 main 已前进，暂存区未完成替换。保留 index.lock，请交给 AI 核对。')
    throw error
  } finally {
    if (!advanced) rmSync(lock,{force:true})
  }
}

export async function syncMerged(root,plan,state,pr,{branch,checkRepo,stage}) {
  check(state.pushed && oid(state.sha) && pr?.state==='merged' && pr.sha===state.sha &&
    oid(pr.mergeSha) && pr.mergeSha!==plan.base,'没有与本次交付匹配的 PR 合并凭据。')
  const dir=git(root,'rev-parse','--absolute-git-dir'),head=git(root,'rev-parse','HEAD')
  requireMain(root,dir,head)
  checkRepo()
  stage('核对远端 main')
  git(root,'fetch','--no-write-fetch-head','--no-tags','--no-prune','--no-recurse-submodules',
    'origin','refs/heads/main:refs/remotes/origin/main')
  const target=git(root,'rev-parse','refs/remotes/origin/main')
  for (const [from,to] of [[plan.base,head],[head,target],[plan.base,pr.mergeSha],[pr.mergeSha,target]])
    check(git(root,'merge-base',from,to)===from,'本地历史已分叉或远端 main 未包含本次合并。')
  const scope=delivered(root,plan,state,pr.mergeSha)
  // Once this merge is already in our history, a later revert and reapply
  // must never make an unrelated edit look like leftover delivery content.
  if (git(root,'merge-base',head,pr.mergeSha)===pr.mergeSha) scope.clear()
  checkRepo()
  const remote=()=>remoteHeads(root,branch).main
  check(remote()===target,'远端 main 已变化，请重新同步。')
  stage('同步本地 main')
  const matched=head===target?0:await fastForward(root,dir,head,target,{...plan,sha:state.sha},scope)
  requireMain(root,dir,target)
  checkRepo()
  check(remote()===target && git(root,'rev-parse','refs/remotes/origin/main')===target,'远端 main 又有更新，请重新同步。')
  return {status:'synced',main:target,previous:head,merged:pr.mergeSha,matched}
}
