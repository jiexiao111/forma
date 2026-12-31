import {execFileSync} from 'node:child_process'
import {existsSync,lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {contributionPath,parseContributions} from '../service/contribution-index.mjs'

const implementation=path=>/^(?:service|web|mac|scripts|skills|bin)\/.+\.(?:[cm]?js|swift|html|css|sh)$/.test(path) ||
  ['bin/forma','skills/forma/scripts/forma','.githooks/pre-commit'].includes(path)

function repository(root) {
  // Read Git objects without invoking diff drivers or fetching missing history.
  const env={...process.env,GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0'}
  return (...args)=>execFileSync('git',['--literal-pathspecs','-c','core.fsmonitor=false','-c','blame.ignoreRevsFile=',...args],
    {cwd:root,encoding:'utf8',env,maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']})
}

function reader(root,git,staged) {
  if (staged) {
    const files=new Map()
    for (const entry of git('ls-files','--stage','-z','--',contributionPath,'docs/engineering/').split('\0')) {
      const match=/^100\d{3} ([\da-f]+) 0\t(.+)$/u.exec(entry)
      if (match) files.set(match[2],match[1])
    }
    return path=>files.has(path)?git('cat-file','blob',files.get(path)):''
  }
  return path=>{
    let file=root
    for (const part of path.split('/')) {
      if (!part || part==='..' || part==='.') return ''
      file=join(file,part)
      const stat=lstatSync(file,{throwIfNoEntry:false})
      if (!stat || stat.isSymbolicLink()) return ''
      if (!stat.isDirectory()) return stat.isFile() && file===join(root,path)?readFileSync(file,'utf8'):''
    }
    return ''
  }
}

// Resolve rows against a pinned HEAD, never against Git's implicit working copy.
// Require the exact current table row. An older line with the same key is not proof.
function origins(git,head) {
  if (!git('ls-tree','-z',head,'--',contributionPath).startsWith('100')) return new Map()
  const lines=[],commits=new Map()
  let commit
  for (const line of git('blame','--line-porcelain','--no-textconv',head,'--',contributionPath).split('\n')) {
    if (line.startsWith('\t')) {
      const row=line.slice(1)
      lines.push(row)
      commits.set(row,commits.has(row)?null:commit)
    } else if (/^[a-f\d]{40,64} \d+ \d+/.test(line)) commit=line.split(' ')[0]
  }
  const result=new Map()
  const text=lines.join('\n')
  if (text.trim()) for (const row of parseContributions(text).rows.values()) result.set(row,commits.get(row))
  return result
}

function changes(git,commit) {
  // Read the real parent from the commit. Shallow boundaries must not masquerade
  // as initial commits introducing every file in their tree.
  const headers=git('cat-file','commit',commit).split('\n\n',1)[0]
  const parents=[...headers.matchAll(/^parent ([a-f\d]+)$/gm)].map(m=>m[1])
  if (parents.length>1) throw Error('merge')
  const diff=git('diff-tree','--find-renames=100%','--diff-filter=AM','--no-ext-diff','--no-textconv','--no-abbrev','--raw','-r','-z',
    '--no-commit-id','--root',...parents,commit,'--').split('\0')
  const files=new Map()
  for (let i=0;i+1<diff.length;i+=2) {
    const [,mode,before,after]=diff[i].split(' ')
    if (mode.startsWith('100') && before!==after) files.set(diff[i+1],{before,after})
  }
  const read=id=>/^0+$/.test(id)?'':git('cat-file','blob',id)
  function changed(path) {
    const file=files.get(path)
    if (!file) return false
    const content=read(file.after).trim()
    return content && content!==read(file.before).trim()
  }
  const code=[...files.keys()].some(path=>implementation(path) && changed(path))
  const index=files.get(contributionPath)
  const previous=index?new Set(read(index.before).split('\n')):null
  return {changed,previous,code,short:git('rev-parse','--short=7',commit).trim()}
}

export function inspectContributions(root,{staged=false}={}) {
  const scope=staged?'index':'worktree'
  const empty=notice=>({scope,items:[],notice})
  const git=existsSync(join(root,'.git'))?repository(root):null
  if (staged && !git) return empty('没有 Git 暂存区，无法核对技术贡献。')
  const read=reader(root,git,staged)
  const text=read(contributionPath)
  if (!text.trim()) return empty('技术贡献索引尚无内容。')
  const {entries,rows}=parseContributions(text)
  if (!entries.size) return empty('尚无技术贡献记录。')
  let head,byRow
  try {
    head=git?.('rev-parse','--verify','HEAD^{commit}').trim()
    if (head) byRow=origins(git,head)
  } catch { /* Unborn branch, incomplete history or an unreadable previous index. */ }

  const commits=new Map(),historical=new Map()
  function verify(entry) {
    const row=rows.get(entry.key),origin=byRow?.get(row)
    const item={...entry,commit:null,short:null,pending:byRow?!origin:null}
    const unavailable=(reason,status='unverified')=>({...item,status,reason})
    if (!read(entry.evidence).trim()) return unavailable('缺少工程依据')
    if (!head) return unavailable(git?'尚无可读的 Git 历史':'非 Git 工作区')
    const auto=entry.git==='自动'
    let hash=origin
    if (auto && !byRow) return unavailable('无法追溯贡献行')
    if (auto && !hash) return unavailable('贡献行新增或改动，尚未提交','pending')
    if (!auto && !historical.has(entry.git)) {
      const matches=git('rev-parse','--disambiguate='+entry.git).trim().split('\n')
      if (matches.length!==1 || !matches[0] || git('cat-file','-t',matches[0]).trim()!=='commit')
        return unavailable('历史提交不存在或编号不唯一')
      hash=matches[0]
      try { git('merge-base','--is-ancestor',hash,head) }
      catch { return unavailable('无法在当前历史中核验此提交') }
      historical.set(entry.git,hash)
    }
    if (!auto) hash=historical.get(entry.git)
    if (!commits.has(hash)) commits.set(hash,changes(git,hash))
    const {changed,previous,code,short}=commits.get(hash)
    if (!code) return unavailable('该提交没有实现变更')
    if (auto) {
      if (!previous || !changed(entry.evidence)) return unavailable('贡献行与对应工程依据未在同一提交中变更')
      if (previous.has(row)) return unavailable('该提交只移动了已有贡献行')
    }
    return {...item,commit:hash,short,status:'linked',reason:auto?'同一提交含贡献行、工程依据和实现':'指定历史提交含实现'}
  }
  const items=[...entries.values()].map(entry=>{
    try { return verify(entry) }
    catch { return {...entry,commit:null,short:null,pending:null,status:'unverified',reason:'历史不足或无法核对该提交'} }
  })
  return {scope,items}
}

export function formatContributions({scope,items,notice},compact=false) {
  if (notice) return notice
  const linked=items.filter(item=>item.commit).length
  const pending=items.filter(item=>item.pending).length
  const lines=['技术贡献 · '+(scope==='index'?'暂存区':'工作区')+' · 已关联 Git '+linked+'/'+items.length+
    (pending?' · 贡献行未提交 '+pending+' 项':'')]
  if (compact) return lines.join('\n')+' · 详情请用 node scripts/inspect.mjs --contributions'+(scope==='index'?' --staged':'')
  for (const item of items) {
    lines.push(item.summary+'（'+item.key+'）',
      '  关键决策 '+item.decision+' · 工程依据 '+item.evidence,
      '  Git '+(item.short??'未关联')+' · '+item.reason+(item.pending && item.commit?' · 贡献行未提交':''))
  }
  return lines.join('\n')
}
