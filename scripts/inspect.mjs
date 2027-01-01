import {parseArgs} from 'node:util'
import {projectFacts,formatFacts} from './doc-facts.mjs'
import {inspectContributions,formatContributions} from './contribution-git.mjs'
import {execFileSync} from 'node:child_process'
import {existsSync,lstatSync,readFileSync} from 'node:fs'
import {join,posix,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const project=fileURLToPath(new URL('../',import.meta.url))
const relevant=p=>/^(?:docs|tests|service|scripts|web|mac|bin|skills|\.githooks)\/|^[^/]+\.md$/i.test(p)
const kind=p=>p.endsWith('.md')||p.startsWith('docs/')?'docs':p.startsWith('tests/')?'tests':'code'
const textFile=p=>p.endsWith('.md') || (!p.startsWith('docs/') &&
  /\.(?:m?js|swift|html|css|sh|plist|yaml)$|\/(?:forma|pre-commit)$/.test(p))
const stem=p=>posix.basename(p).replace(/(?:\.test)?\.[^.]+$/,'').replace(/[-_ ]/g,'').toLowerCase()
const sorted=items=>[...new Set(items)].sort()

// Read Git objects by ID, never by interpolating a user path into a revspec.
function snapshots(root,{staged,base='HEAD'}) {
  const git=(args,input)=>execFileSync('git',args,{cwd:root,input,maxBuffer:64*1024*1024})
  const list=(...args)=>git(args).toString().split('\0').filter(Boolean)
  const unborn=base==='HEAD' && !git(['rev-list','--all','-1']).length
  const rev=unborn?'empty':git(['rev-parse','--verify','--end-of-options',base+'^{commit}']).toString().trim()
  function tree(index) {
    const entries=index?list('ls-files','--stage','-z'):list('ls-tree','-rz',rev)
    const result=new Map(),ids=[]
    for (const row of entries) {
      const tab=row.indexOf('\t'),path=row.slice(tab+1)
      if (!relevant(path)) continue
      const fields=row.slice(0,tab).split(' ')
      if (index && fields[2]!=='0') throw Error('请先解决合并冲突 '+path)
      result.set(path,'')
      if (/^100/.test(fields[0]) && textFile(path)) ids.push([path,fields[index?1:2]])
    }
    if (!ids.length) return result
    const data=git(['cat-file','--batch'],ids.map(([,id])=>id+'\n').join(''))
    let at=0
    for (const [path,id] of ids) {
      const end=data.indexOf(10,at)
      const [hash,type,n]=data.toString('ascii',at,end).split(' ')
      if (hash!==id || type!=='blob') throw Error('无法读取 Git 对象 '+path)
      at=end+1
      result.set(path,data.toString('utf8',at,at+Number(n)))
      at+=Number(n)+1
    }
    return result
  }
  const before=unborn?new Map():tree(false)
  const changes=unborn?list('ls-files','-z'):list('diff','--no-renames','--name-only','-z',...(staged?['--cached']:[]),rev,'--')
  if (staged) return {before,after:tree(true),changes,rev}
  const after=new Map()
  const untracked=list('ls-files','--others','--exclude-standard','-z').filter(relevant)
  for (const path of new Set([...before.keys(),...list('ls-files','-z'),...untracked])) {
    if (!relevant(path)) continue
    let current=root,stat
    for (const part of path.split('/')) {
      current=join(current,part)
      stat=lstatSync(current,{throwIfNoEntry:false})
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) break
    }
    if (current===join(root,path) && (stat?.isFile()||stat?.isSymbolicLink()))
      after.set(path,stat.isFile() && textFile(path)?readFileSync(current,'utf8'):'')
  }
  return {before,after,changes:[...changes,...untracked],rev}
}

// Direct references are stronger evidence than matching names. Keep the two
// kinds of evidence distinguishable and avoid traversing every directory index.
function graph(files) {
  const outgoing=new Map(),incoming=new Map(),names=new Map(),labels=new Map()
  const swiftTypes=new Map()
  for (const [path,text] of files) if (path.endsWith('.swift')) {
    for (const [,name] of text.matchAll(/^(?:final\s+)?(?:class|struct|enum|protocol|actor)\s+(\w+)/gm))
      swiftTypes.set(name,path)
  }
  function connect(from,to,reason) {
    if (from===to || !files.has(to)) return
    if (!outgoing.has(from)) outgoing.set(from,new Map())
    if (!incoming.has(to)) incoming.set(to,new Map())
    outgoing.get(from).set(to,reason)
    incoming.get(to).set(from,reason)
  }
  for (const [path,text] of files) {
    const key=stem(path)
    if (key!=='readme' && key!=='index' && key.length>1) {
      if (!names.has(key)) names.set(key,[])
      names.get(key).push(path)
    }
    if (path==='web/vendor.js') continue
    for (const [ref] of text.matchAll(/\b(?:service|web|mac|bin|skills|scripts|tests)\/[\w./-]+\.(?:mjs|js|swift|html|sh|css|md)\b/g))
      connect(path,ref,'路径引用')
    const relative=(ref,reason)=>connect(path,posix.join(posix.dirname(path),ref),reason)
    if (path.endsWith('.md')) {
      for (const [,link] of text.matchAll(/\]\(([^)#\n]+\.md)(?:#[^\s)]*)?(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/g)) {
        try { relative(decodeURIComponent(link),'文档链接') } catch { /* check-docs reports malformed links */ }
      }
    } else {
      for (const [,ref] of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\bnew URL\(\s*|(?:href|src)=)['"]([^'"]+)['"]/g))
        relative(ref.split(/[?#]/)[0],'模块或资源依赖')
    }
    if (path.endsWith('.swift')) {
      for (const token of new Set(text.match(/\b[A-Z]\w+/g))) {
        if (swiftTypes.has(token)) connect(path,swiftTypes.get(token),'Swift 类型名')
      }
    }
    function control(name) {
      if (!name || name.length>24 || !/[\u4e00-\u9fff]/.test(name)) return
      if (!labels.has(path)) labels.set(path,new Map())
      const hits=[...files].filter(([p,t])=>p.endsWith('.md') &&
        (t.includes('「'+name+'」') || t.includes('「'+name.replace(/…$/,'')+'」'))).map(([p])=>p)
      labels.get(path).set(name,hits)
    }
    if (path.startsWith('web/')) {
      for (const [,attrs,body] of text.replace(/<!--[\s\S]*?-->/g,'').matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g))
        control(attrs.match(/aria-label="([^"]+)"/)?.[1]||body
          .replace(/<span\b[^>]*class="review-count"[^>]*>[\s\S]*?<\/span>/g,'')
          .replace(/<[^>]+>/g,'').trim())
    } else if (path.endsWith('.swift')) {
      for (const [,name] of text.matchAll(/^\s*(?:add\((?:\w+,\s*)?|\w+\.addButton\(withTitle:\s*)"([^"\\]+)"/gm))
        control(name)
      for (const [,a,b] of text.matchAll(/^\s*add\(row\.folder \? "([^"]+)" : "([^"]+)"/gm)) {
        control(a)
        control(b)
      }
    }
  }
  return {outgoing,incoming,names,labels}
}

export function inspect(root=project,options={}) {
  if (options.contributions) return inspectContributions(root,options)
  const {before,after,changes,rev}=snapshots(root,options)
  if (options.facts) return projectFacts(after)
  const previous=graph(before),current=graph(after)
  const query=options.feature,all=sorted([...before.keys(),...after.keys()])
  const targets=options.file?[options.file]:query?all.filter(p=>stem(p)===stem(query)):
    sorted(changes.filter(p=>before.has(p)||after.has(p)))
  if ((query||options.file) && (!targets.length||!all.includes(targets[0]))) throw Error('未找到对应的项目文件或场景')
  const items=targets.map(path=>{
    const evidence=new Map(),controls=[],indirect=new Map()
    function add(file,reason) {
      if (file===path || evidence.has(file)) return
      evidence.set(file,{file,reason,removed:!after.has(file)})
    }
    for (const g of [current,previous]) {
      const old=g===previous?'原有':''
      for (const [p,r] of g.incoming.get(path)??[]) add(p,old+'被引用 · '+r)
      for (const [p,r] of g.outgoing.get(path)??[]) add(p,old+r)
      for (const p of g.names.get(stem(path))??[]) add(p,old+'同名场景')
      if (kind(path)==='code') {
        for (const caller of g.incoming.get(path)?.keys()??[]) {
          for (const p of g.incoming.get(caller)?.keys()??[]) {
            if (kind(caller)==='code' && kind(p)==='tests' && !indirect.has(p)) indirect.set(p,old+'经 '+caller)
          }
        }
        // Match test action strings such as taskreview to task-review.mjs.
        const key=stem(path)
        if (key.length>=5) for (const [p,text] of (g===current?after:before)) {
          if (kind(p)==='tests' && (text.includes("'"+key+"'")||text.includes('"'+key+'"'))) add(p,old+'同名操作')
        }
      }
    }
    for (const [g,other,change] of [[current,previous,'新增'],[previous,current,'移除']]) {
      for (const [name,docs] of g.labels.get(path)??[]) {
        if (other.labels.get(path)?.has(name)) {
          if (g===current && name.length>=3) for (const p of docs) add(p,'控件「'+name+'」')
          continue
        }
        controls.push({change,name,docs})
        for (const p of docs) add(p,change+'控件「'+name+'」')
      }
    }
    for (const p of [...evidence.keys()]) {
      if (p.startsWith('docs/engineering/') && kind(path)==='code') {
        for (const g of [current,previous]) for (const ref of g.outgoing.get(p)?.keys()??[]) {
          if (kind(ref)==='tests') add(ref,'文档提及 · '+p)
          if (ref.startsWith('docs/architecture/') && !ref.endsWith('/README.md')) add(ref,'架构依据 · '+p)
        }
      }
      if (kind(p)!=='docs' || p.endsWith('/README.md') || kind(path)==='docs') continue
      for (const g of [current,previous]) for (const sibling of g.names.get(stem(p))??[]) {
        if (kind(sibling)==='docs') add(sibling,'同名文档 · '+p)
      }
    }
    if (![...evidence.keys()].some(p=>kind(p)==='tests' && after.has(p)))
      for (const [p,reason] of indirect) add(p,reason)
    const groups={code:[],tests:[],docs:[]}
    for (const item of evidence.values()) groups[kind(item.file)].push(item)
    const gaps=[]
    if (kind(path)==='code') for (const key of ['docs','tests']) {
      if (!groups[key].some(x=>!x.removed)) gaps.push(key)
    }
    const status=!after.has(path)?'D':!before.has(path)?'A':changes.includes(path)?'M':'='
    return {path,status,...groups,gaps,controls}
  })
  return {base:rev,scope:options.staged?'index':'worktree',items}
}

export function formatImpact(result,compact=false) {
  const lines=['变更影响核对 · '+result.base.slice(0,8)+' · '+(result.scope==='index'?'暂存区':'工作区')+' · '+result.items.length+' 个目标']
  for (const item of result.items) {
    lines.push(item.status+' '+item.path)
    for (const [key,label] of [['code','关联实现'],['tests','候选测试'],['docs','复核文档']]) {
      const entries=item[key]
      if (!entries.length || compact && key==='code') continue
      if (compact) lines.push('  '+label+'  '+entries.slice(0,4).map(x=>x.file).join('、')+
        (entries.length>4?' 等 '+entries.length+' 项':''))
      else for (const {file,reason,removed} of entries)
        lines.push('  '+label+'  '+file+'  ('+reason+(removed?'，已删除':'')+')')
    }
    for (const {change,name,docs} of item.controls)
      lines.push('  '+change+'控件「'+name+'」'+(docs.length?'':'，未匹配到带引号的说明'))
    for (const gap of item.gaps) lines.push('  请复核  未找到关联'+(gap==='tests'?'测试':'文档'))
  }
  return lines.join('\n')
}

// Advisory only. Archives without Git still run the mandatory checks.
export function reportImpact(root,staged=false) {
  if (!existsSync(join(root,'.git'))) return
  try {
    const result=inspect(root,{staged})
    if (result.items.length) console.log(formatImpact(result,true))
  } catch (e) { console.warn('未完成 Git 影响分析，请人工复核。'+e.message) }
  reportContributions(root,staged)
}

export function reportContributions(root=project,staged=false) {
  try {
    const result=inspectContributions(root,{staged})
    console.log(formatContributions(result,true))
    return result
  } catch (e) { console.warn('未完成技术贡献核对，请人工复核。'+e.message) }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const {values}=parseArgs({options:{
      staged:{type:'boolean'},json:{type:'boolean'},facts:{type:'boolean'},file:{type:'string'},
      feature:{type:'string'},base:{type:'string'},help:{type:'boolean'},contributions:{type:'boolean'},
    }})
    if (values.help) console.log('node scripts/inspect.mjs [--file 相对路径 | --feature 模块名或页面名 | --facts | --contributions] [--base 修订] [--staged] [--json]')
    else {
      if (values.file && values.feature) throw Error('请选择 --file 或 --feature')
      if (values.facts && (values.file || values.feature || values.base)) throw Error('--facts 仅与 --staged 和 --json 组合使用')
      if (values.contributions && (values.file || values.feature || values.base || values.facts))
        throw Error('--contributions 仅与 --staged 和 --json 组合使用')
      const result=inspect(project,values)
      const format=values.contributions?formatContributions:values.facts?formatFacts:formatImpact
      console.log(values.json?JSON.stringify(result,null,2):format(result))
    }
  } catch (e) { console.error(e.message);process.exitCode=1 }
}
