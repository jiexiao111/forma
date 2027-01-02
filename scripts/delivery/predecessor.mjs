import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {indexPath,parseIndex} from '../../service/decision-index.mjs'
import {contributionPath,parseContributions} from '../../service/contribution-index.mjs'
import {baseline,git,runGit} from './git.mjs'
import {check,readLocal,verifyTables} from './scope.mjs'
import {changedDocuments} from './revision.mjs'

const oid=value=>typeof value==='string' && /^[a-f0-9]{40}$/.test(value)
const parsers=new Map([[indexPath,parseIndex],[contributionPath,parseContributions]])

// Build a comparison tree without touching HEAD, branches, or the real index.
function overlay(root,tree,files) {
  const dir=mkdtempSync(join(tmpdir(),'forma-base-')),index=join(dir,'index')
  const temp=(...args)=>runGit(root,args,{index})
  try {
    temp('read-tree',tree)
    for (const {name,mode,bytes} of files) {
      if (!mode) temp('update-index','--force-remove','--',name)
      else {
        const blob=runGit(root,['hash-object','-w','--stdin'],{input:bytes})
        temp('update-index','--add','--cacheinfo',mode,blob,name)
      }
    }
    return temp('write-tree')
  } finally { rmSync(dir,{recursive:true,force:true}) }
}

// A preceding accepted batch can be registered locally before its PR exists.
// Only the files verified against that sealed batch enter the expected tree.
export function acceptedTree(root,plan,files) {
  return overlay(root,plan.after?.tree ?? plan.base,files.map(({name,mode,hash})=>{
    const file=readLocal(root,name)
    check((file?.mode??null)===mode && (file?.hash??null)===hash,'前置交付文件已变化。')
    return {name,...file}
  }))
}

// A merge conflict in an automatic table can only be resolved by replaying
// the predecessor's announced rows onto unchanged keys in the new main.
function combine(name,ancestor,main,tip) {
  const parse=parsers.get(name)
  check(parse && ancestor && main && tip && main.mode===ancestor.mode && main.mode===tip.mode,
    '前置交付与 main 存在未解决的文件冲突。')
  const prior=parse(ancestor.bytes.toString()),next=parse(main.bytes.toString()),incoming=parse(tip.bytes.toString())
  for (const [key,row] of incoming.rows) {
    if (prior.rows.get(key)===row) continue
    check(next.rows.get(key)===prior.rows.get(key),'前置交付和 main 修改了同一索引条目。')
    next.rows.delete(key)
    next.rows.set(key,row)
  }
  return {name,mode:main.mode,bytes:Buffer.from(next.render())}
}

export function publishedTree(root,base,slug,commit,plan) {
  check(oid(commit) && git(root,'rev-parse','refs/remotes/origin/codex/'+slug)===commit &&
    git(root,'rev-list','--parents','-1',commit)===commit+' '+plan.base &&
    git(root,'merge-base',base,commit)===plan.base,'前置分支、提交或共同基线不匹配。')
  const ancestor=name=>baseline(root,plan.base,name),tip=name=>baseline(root,commit,name)
  const files=[...plan.files,...changedDocuments(plan,ancestor),...verifyTables(plan,ancestor,tip)]
  const paths=new Set(git(root,'diff','--no-renames','--name-only','-z',plan.base,commit,'--').split('\0').filter(Boolean))
  for (const {name,hash,mode} of files) {
    const file=tip(name)
    check(paths.delete(name) && (file?.hash??null)===hash && (file?.mode??null)===mode,'前置提交与已登记文件不符。')
  }
  check(!paths.size,'前置提交含未登记路径。')
  const [tree,...conflicts]=git(root,'merge-tree','--write-tree','--no-messages','--name-only','-z',base,commit).split('\0').filter(Boolean)
  check(oid(tree),'无法计算前置交付的合并结果。')
  const main=name=>baseline(root,base,name)
  const result=conflicts.length ? overlay(root,tree,conflicts.map(name=>
    combine(name,ancestor(name),main(name),tip(name)))) : tree
  verifyTables(plan,main,name=>baseline(root,result,name))
  return result
}

// A comparison tree is never the parent of a published commit. Require the
// actual integrated main, including the pinned predecessor, on every retry.
export function integratedBase(root,plan,head) {
  const {tree,commit}=plan.after
  check(oid(tree) && oid(head) && git(root,'merge-base',plan.base,head)===plan.base &&
    (!commit || oid(commit) && git(root,'merge-base',commit,head)===commit) &&
    git(root,'rev-parse',head+'^{tree}')===tree,'前置交付尚未合入或 main 与登记时预计的合并结果不同。')
  return head
}
