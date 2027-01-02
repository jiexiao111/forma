import {execFile,execFileSync,spawnSync} from 'node:child_process'
import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {inspectContributions} from '../contribution-git.mjs'
import {check,digest,readLocal} from './scope.mjs'

function environment() {
  const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_NO_REPLACE_OBJECTS:'1'}
  for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR','GIT_OBJECT_DIRECTORY',
    'NODE_OPTIONS','NODE_TEST_CONTEXT','GH_TOKEN','GITHUB_TOKEN','CODEX_THREAD_ID']) delete env[name]
  return env
}
export function git(root,...args) {
  return runGit(root,args)
}

export function runGit(root,args,{index,input}={}) {
  const env=environment()
  if (index) env.GIT_INDEX_FILE=index
  try {
    return execFileSync('git',['--literal-pathspecs',...args],{cwd:root,env,input,encoding:'utf8',
      stdio:'pipe',timeout:120000,maxBuffer:32*1024*1024}).trimEnd()
  } catch (error) {
    // merge-tree returns 1 together with the tree and conflicted paths.
    if (args[0]==='merge-tree' && error.status===1 && error.stdout?.includes('\0')) return error.stdout
    throw Error('Git '+args[0]+' 失败，请核对仓库状态、钩子与访问权限。')
  }
}

// Have Git lock both refs and compare their old values before any checkout.
// Closing the input without commit aborts the prepared transaction.
export function advanceMain(root,head,target,checkout) {
  return new Promise((resolve,reject)=>{
    let failure,prepared=false,output=''
    const child=execFile('git',['update-ref','--no-deref','-m','Forma: fast-forward after merged PR','--stdin'],
      {cwd:root,env:environment(),timeout:120000},(error,stdout)=>{
        if (failure) reject(failure)
        else if (error || !prepared || !stdout.endsWith('commit: ok\n'))
          reject(Error('Git 未完成快进，请核对 main、远端跟踪分支及锁。'))
        else resolve()
      })
    child.stdin.on('error',()=>{}) // Failure to prepare can close the pipe first.
    child.stdout.on('data',chunk=>{
      output+=chunk
      if (prepared || !output.includes('prepare: ok\n')) return
      prepared=true
      try { checkout() } catch (error) { failure=error }
      child.stdin.end(failure?'abort\n':'commit\n')
    })
    child.stdin.write('start\nverify refs/remotes/origin/main '+target+'\nupdate refs/heads/main '+target+' '+head+'\nprepare\n')
  })
}

export function baseline(root,base,name) {
  const line=git(root,'ls-tree','-z',base,'--',name)
  if (!line) return null
  const match=/^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(line)
  check(match && match[3]===name,'基线含非普通文件或路径不一致。')
  const bytes=execFileSync('git',['cat-file','blob',match[2]],{cwd:root,env:environment(),stdio:'pipe',maxBuffer:32*1024*1024})
  return {bytes,hash:digest(bytes),mode:match[1]}
}

export function remoteHeads(root,branch) {
  const ref='refs/heads/'+branch
  const rows=git(root,'ls-remote','--heads','origin','refs/heads/main',ref)
  const refs=new Map(rows.split('\n').map(line=>line.split('\t').reverse()))
  return {main:refs.get('refs/heads/main'),branch:refs.get(ref)}
}

export function pushNewBranch(root,branch,sha) {
  check(/^codex\/[a-z0-9][a-z0-9-]{0,59}$/.test(branch) && /^[a-f0-9]{40}$/.test(sha),'功能分支或提交无效。')
  const ref='refs/heads/'+branch
  // Empty expected value requires an absent ref, even if a concurrent
  // branch creation would otherwise allow a fast-forward.
  git(root,'-c','push.followTags=false','push','--porcelain','--force-with-lease='+ref+':','origin',sha+':'+ref)
}

function checkStage(root,files) {
  const names=git(root,'diff','--cached','--no-renames','--name-only','-z').split('\0').filter(Boolean)
  check(JSON.stringify(names.sort())===JSON.stringify(files.map(f=>f.name).sort()),'暂存范围不符或包含无变更文件。')
  git(root,'-c','core.whitespace=cr-at-eol','diff','--cached','--check')
  const tree=git(root,'write-tree')
  for (const {name,hash,mode} of files) {
    const entry=baseline(root,tree,name)
    check((entry?.hash ?? null)===hash && (entry?.mode ?? null)===mode,'暂存内容或权限与登记不符。')
  }
  return tree
}

function run(root,args) {
  const result=spawnSync(process.execPath,args,{cwd:root,env:environment(),encoding:'utf8',stdio:'pipe',maxBuffer:32*1024*1024})
  const name=args[0].startsWith('scripts/') ? args[0] : '服务和界面回归'
  check(!result.error && result.status===0,'隔离检查失败，请在本地复验 '+name+'。')
  // Automated indexes grow with every acceptance. Their length alone is
  // expected. Other review warnings need a person or AI to assess the text.
  if (name==='scripts/check-docs.mjs') {
    const messages=result.stderr.split(/\r?\n/).filter(line=>line.trim())
    check(messages.every(line=>/^请复核  docs\/collaboration\/(关键决策|技术贡献)\.md 约 \d+ 字，超过 600 字，请按阅读场景复核$/.test(line)),
      '文档有待判断的提醒，请核对 node scripts/check-docs.mjs 的输出。')
  }
  if (name==='scripts/inspect.mjs')
    check(!/请复核  未找到关联|未匹配到带引号的说明/.test(result.stdout),'影响分析发现未覆盖的关联，请检查 node scripts/inspect.mjs。')
  return result.stdout
}

function regression(root,source,files) {
  const deps='tests/ui/node_modules'
  if (existsSync(join(source,deps))) cpSync(join(source,deps),join(root,deps),{recursive:true,verbatimSymlinks:true})
  const native=files.some(({name})=>/^(?:mac|web|service|bin|skills)\/|^scripts\/(?:build\.sh|signing\.mjs)$/.test(name))
  return native ? run(root,['scripts/update.mjs','--check']) :
    run(root,['--input-type=module','-e',"import {runRegression} from './scripts/update-checks.mjs'; runRegression(process.cwd())"])
}

// Report only the project counters, never relay subprocess output or source text.
function counters(text) {
  return text.split(/\r?\n/).filter(line=>/^(?:\d+ 篇文档，\d+ 个本地链接，\d+ 个资源，\d+ 个模块，\d+ 项实现核对，0 个错误，\d+ 项提醒|(?:服务与工程|工作台界面)回归通过 \d+\/\d+|Forma Test 三轮隔离验证通过，原工作台探测成功 \d+ 次。)$/.test(line))
}

// Never check out a branch, reset, stash, or change the index in the source tree.
// Only this ephemeral detached worktree is removed on failure.
export function verifyAndCommit(root,plan,files,{commit,stage,recheck,results,readApproved=name=>readLocal(root,name)}) {
  const parent=join(root,'build')
  mkdirSync(parent,{recursive:true})
  check(lstatSync(parent).isDirectory(),'构建目录不能是链接。')
  const tmp=mkdtempSync(join(parent,'.deliver-'))
  const work=join(tmp,'checkout')
  git(root,'worktree','add','-q','--detach',work,plan.base)
  try {
    for (const {name,mode,hash} of files) {
      const dest=join(work,name),content=readApproved(name)
      check((content?.hash ?? null)===hash,'复制前文件已变化。')
      readLocal(work,name) // Reject symlinks in the base tree as well.
      if (!content) rmSync(dest)
      else {
        mkdirSync(dirname(dest),{recursive:true})
        if (existsSync(dest)) rmSync(dest)
        writeFileSync(dest,content.bytes,{mode:mode==='100755'?0o755:0o644,flag:'wx'})
      }
    }
    git(work,'add','--',...files.map(f=>f.name))
    const tree=checkStage(work,files)
    stage('影响分析')
    run(work,['scripts/inspect.mjs','--staged'])
    stage('文档检查')
    results.push(...counters(run(work,['scripts/check-docs.mjs','--staged'])))
    stage('回归测试')
    results.push(...counters(regression(work,root,files)))
    check(git(work,'write-tree')===tree && !git(work,'diff','--name-only') &&
      !git(work,'ls-files','--others','--exclude-standard'),'检查期间隔离快照发生变化。')
    recheck()
    if (!commit) return
    stage('本地提交')
    git(work,'commit','-m',plan.title)
    const sha=git(work,'rev-parse','HEAD')
    check(git(work,'rev-parse','HEAD^{tree}')===tree && git(work,'rev-parse','HEAD^')===plan.base,'提交内容或父提交变化。')
    stage('贡献关联')
    const {items}=inspectContributions(work)
    for (const {contribution} of plan.decisions) if (contribution)
      check(items.some(i=>i.key===contribution.key && i.status==='linked'),'无法核实技术贡献的 Git 关联。')
    return sha
  } finally {
    git(root,'worktree','remove','--force',work)
    rmSync(tmp,{recursive:true,force:true})
  }
}
