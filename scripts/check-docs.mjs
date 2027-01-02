import {readFileSync, readdirSync, lstatSync, mkdtempSync, rmSync} from 'node:fs'
import {join, posix, resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {spawnSync, execFileSync} from 'node:child_process'
import {Script} from 'node:vm'
import {markdownLanguage} from '../web/vendor.js'
import {inlineTarget} from '../web/images.js'
import {checkImplementation,currentGuidance} from './check-doc-implementation.mjs'
import {checkProjectChoice} from './check-doc-projects.mjs'
import {checkReadonlyDelivery} from './check-doc-readonly.mjs'
import {reportImpact} from './inspect.mjs'
import {projectFacts} from './doc-facts.mjs'
import {indexPath,parseIndex} from '../service/decision-index.mjs'
import {contributionPath,parseContributions} from '../service/contribution-index.mjs'
import {inspectContributions} from './contribution-git.mjs'
import {isSkillDocument} from './skill-document.mjs'

const project = fileURLToPath(new URL('../',import.meta.url))
const homes = {
  guide:'README.md', product:'PRODUCT.md', architecture:'ARCHITECTURE.md',
  engineering:'ARCHITECTURE.md', design:'DESIGN.md', 'design-spec':'AGENTS.md',
  backlog:'AGENTS.md', collaboration:'AGENTS.md',
}
const diagramBase='docs/architecture/forma-architecture'
const promptFile='docs/collaboration/maintenance-prompts.md'
const acceptance='docs/engineering/开发与测试/第一里程碑验收.md'
const readerLimit=600
const technicalLimit=1800
// Estimate reading length, counting link labels but not their destinations.
function readingLength(text) {
  return Array.from(text.replace(/\[([^\]]*)\]\([^)]+\)/g,'$1')
    .replace(/[\s#|`*]/g,'')).length
}

function requiresIndex(dir) {
  return !dir.startsWith('docs/backlog/')
}

function reviewStructure(pages,dirs,warnings,report) {
  const chinese=/\p{Script=Han}/u
  for (const [file,page] of pages) {
    if (!file.startsWith('docs/') || file===promptFile) continue
    const name=posix.basename(file)
    if (name!=='README.md' && (!chinese.test(name) || name!==name.trim() || !name.endsWith('.md')))
      warnings.push(file+' 建议使用中文场景名和 .md 后缀，目录首页使用 README.md')
    const limit=/^docs\/(engineering|design-spec)\//.test(file) ? technicalLimit : readerLimit
    if (page.length>limit) warnings.push(file+' 约 '+page.length+' 字，超过 '+limit+' 字，请按阅读场景复核')
  }
  for (const dir of dirs) {
    const depth=dir.split('/').length-1
    const name=posix.basename(dir)
    if (depth===1 ? !/^[a-z]+(?:-[a-z]+)*$/.test(name) : !chinese.test(name) || name!==name.trim())
      warnings.push(dir+' 请核对目录命名，分类用小写英文，场景用中文')
    if (depth>3) warnings.push(dir+' 目录超过三级，请复核是否可以简化')
    const children=[...pages.keys()].filter(f=>posix.dirname(f)===dir && posix.basename(f)!=='README.md')
    if (requiresIndex(dir) && children.length===1 && ![...dirs].some(d=>posix.dirname(d)===dir) &&
        pages.get(children[0]).length+(pages.get(dir+'/README.md')?.length ?? 0)<=readerLimit)
      warnings.push(dir+' 只有一篇短正文，可考虑并入目录首页')
  }
  // The automation reads one stable numbered document. Review each prompt separately.
  const prompt=pages.get(promptFile)
  if (prompt) {
    const ids=prompt.sections.map(s=>s.match(/^## (\d{2}) /)?.[1]).filter(Boolean)
    if (ids.join()!==Array.from({length:13},(_,i)=>String(i).padStart(2,'0')).join())
      report(promptFile,'周期整理专项须按 00 至 12 排列，不能缺号或重号')
    for (const section of prompt.sections) if (readingLength(section)>readerLimit)
      warnings.push(promptFile+' 请复核过长的专项 '+section.split('\n')[0])
  }
}
const markdown = /\.(?:md|markdown)$/i
const sliceText = (text,node) => text.slice(node.from,node.to)
const canonical = label => label.slice(1,-1).trim().replace(/\s+/g,' ').toLowerCase()
const slug = s => s.trim().replace(/\[([^\]]*)\]\([^)]*\)/g,'$1').toLowerCase()
  .replace(/[^\p{L}\p{M}\p{N} _-]/gu,'').replace(/ /g,'-').normalize()

function parsePage(text, report) {
  const anchors = new Set(), refs = new Map(), links = [], paragraphs = []
  const prose=[]
  let start=0
  const line = at => text.slice(0,at).split('\n').length
  let level = 0
  // Use the workbench grammar so examples in fenced and inline code stay inert.
  markdownLanguage.parser.parse(text).iterate({enter(n) {
    const node = n.node, raw = sliceText(text,node)
    if (['FencedCode','CodeBlock','InlineCode','URL','HTMLComment','CommentBlock','Comment'].includes(n.name)) {
      prose.push(text.slice(start,n.from),raw.replace(/[^\n]/g,' '))
      start=n.to
      return false
    }
    if (/^(ATX|Setext)Heading/.test(n.name)) {
      const depth = Number(n.name.at(-1))
      if (depth > level+1) report(line(n.from),'标题跳级')
      level = depth
      const base = slug(raw.split('\n')[0].replace(/^#+\s*|\s+#+$/g,''))
      let id = base
      for (let k=1; anchors.has(id); k++) id = base+'-'+k
      anchors.add(id)
    }
    if (n.name==='Paragraph' && raw.length>=45) {
      const normalized=raw.replace(/\[([^\]]+)\]\([^)]+\)/g,'$1').replace(/[\s*_\x60]/g,'')
      if (normalized.length>=45) paragraphs.push({normalized,line:line(n.from)})
    }
    if (n.name==='LinkReference') {
      const key=node.getChild('LinkLabel'), url=node.getChild('URL')
      if (key && url) refs.set(canonical(sliceText(text,key)),sliceText(text,url).replace(/^<|>$/g,''))
    }
    if (n.name!=='Link' && n.name!=='Image') return
    const label=node.getChild('LinkLabel')
    const dest=inlineTarget(node,(a,b)=>text.slice(a,b))
    const ref=label ? canonical(sliceText(text,label)) : ''
    if (!dest?.target && text[node.to]==='(') report(line(n.from),'链接目标为空或括号未闭合')
    links.push({line:line(n.from),image:n.name==='Image',target:dest?.target,
      ref:ref || canonical(raw.replace(/^!/,'').replace(/\[\]$/,'')), explicit:!!label})
  }})
  if (!level) report(1,'缺少标题')
  for (const link of links) {
    if (!link.target && refs.has(link.ref)) link.target=refs.get(link.ref)
    if (!link.target && link.explicit) report(link.line,'链接不完整或引用未定义')
  }
  prose.push(text.slice(start))
  return {anchors,links,paragraphs,prose:prose.join(''),images:new Set(),out:new Set()}
}

function checkDiagrams(read, report) {
  const base=diagramBase
  const svg=read(base+'.svg'), html=read(base+'.html')
  if (!svg || !html) return
  const xml=spawnSync('xmllint',['--nonet','--noout','-'],{input:svg,encoding:'utf8'})
  if (xml.status!==0) report(base+'.svg',xml.error?.message || xml.stderr.split('\n')[0])
  const attr=(tag,key)=>tag.match(new RegExp('\\s'+key+'="([^"]*)"'))?.[1]
  function signature(body,name) {
    const nodes=new Map(), edges=new Map()
    for (const [tag] of body.matchAll(/<(?:g|path)\s[^>]+>/g)) {
      const node=attr(tag,'data-node-id'), edge=attr(tag,'data-edge-id')
      if (!node && !(edge && tag.startsWith('<path'))) continue
      const fields=node ? ['node-label','node-sublabel'] : ['edge-from','edge-to','edge-label']
      const values=fields.map(key=>attr(tag,'data-'+key))
      const map=node ? nodes : edges
      if (map.has(node||edge) || values.some(v=>!v)) report(name,'图中编号重复或属性不完整 '+(node||edge))
      map.set(node||edge,values)
    }
    for (const [id,[from,to]] of edges) if (!nodes.has(from)||!nodes.has(to)) report(name,'连线端点不存在 '+id)
    if (!nodes.size || !edges.size) report(name,'缺少架构节点或连线')
    return {nodes,signature:JSON.stringify([[...nodes].sort(),[...edges].sort()])}
  }
  const graph=signature(svg,base+'.svg')
  const page=base+'.html'
  const embedded=html.match(/<svg\b[^>]*data-reader-fit[^>]*>[\s\S]*?<\/svg>/)?.[0] || ''
  if (graph.signature!==signature(embedded,page).signature) report(page,'与 SVG 的节点、连线或标签不一致')
  let info, scripts=0
  for (const [,tag,body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    try {
      if (attr(tag,'type')==='application/json') {
        const json=JSON.parse(body)
        if (attr(tag,'id')==='archify-explanations-data') info=json
      } else if (body.trim()) {
        new Script(body,{filename:page}) // Parse only. Never execute document code.
        scripts++
      }
    } catch (e) { report(page,e.message) }
  }
  if (!scripts || !/<\/html>\s*$/i.test(html) || !html.includes('id="btn-theme"')) report(page,'缺少交互脚本、主题按钮或页面结尾')
  for (const id of graph.nodes.keys()) if (!info?.[id]?.trim?.()) report(page,'缺少节点解释 '+id)
}

export function checkDocs(root=project,gitRoot=root) {
  const errors=[], warnings=[], pages=new Map(), dirs=new Set(), resources=new Set()
  const report=(file,msg)=>errors.push(file+'  '+msg)
  const entries=new Map()
  function names(dir) {
    if (!entries.has(dir)) entries.set(dir,readdirSync(join(root,dir)))
    return entries.get(dir)
  }
  // Check spelling even on case-insensitive volumes. Do not follow symlinks.
  function regular(file) {
    let dir=''
    for (const part of file.split('/')) {
      if (!part || part==='..' || !names(dir).includes(part)) return false
      dir=posix.join(dir,part)
      const stat=lstatSync(join(root,dir))
      if (dir===file) return stat.isFile() && stat.size>0
      if (!stat.isDirectory()) return false
    }
  }
  function read(file) {
    if (!regular(file)) { report(file,'文件缺失、为空或不可访问'); return '' }
    return readFileSync(join(root,file),'utf8')
  }
  const scripts=new Set(['tests/ui/reader.mjs','tests/ui/workbench.mjs','tests/images.test.mjs','tests/nested-materials.test.mjs'])
  function add(file) {
    let text=read(file)
    // The YAML header is not a Setext heading. Preserve diagnostic line numbers.
    if (isSkillDocument(file)) text=text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,
      header=>header.replace(/[^\n]/g,''))
    // Prompt instructions also refer to the document by repository path in code blocks.
    if (file===promptFile && text.includes('docs/maintenance-prompts.md'))
      report(file,'周期整理指令仍引用旧路径')
    const page=parsePage(text,(n,msg)=>report(file+':'+n,msg))
    if (file===indexPath) {
      try {
        const table=parseIndex(text)
        page.decisions=table.entries
        if (!table.rows.size) report(file,'关键决策索引为空')
      } catch { report(file,'请核对关键决策表头、日期、状态、原文链接和唯一标识') }
    }
    if (file===contributionPath) {
      try {
        page.contributions=parseContributions(text).entries
        if (!page.contributions.size) report(file,'技术贡献索引为空')
      } catch { report(file,'请核对技术贡献表头、摘要、唯一标识、出处和 Git 编号') }
    }
    page.length=readingLength(text)
    if (file===promptFile) page.sections=text.split(/(?=^## )/m)
    pages.set(file,page)
    for (const [path] of text.matchAll(/\b(?:tests|scripts|service|mac|web)\/[\w./-]+\.(?:mjs|js|swift|sh|html|css)\b/g)) {
      if (!regular(path)) report(file,'引用的项目文件不存在 '+path)
      else if (path.endsWith('.mjs')) scripts.add(path)
    }
  }
  function scan(dir) {
    if (dir!=='docs') dirs.add(dir)
    for (const name of names(dir)) {
      if (name.startsWith('.') || name==='node_modules') continue
      const file=dir+'/'+name
      if (lstatSync(join(root,file)).isDirectory()) scan(file)
      else {
        if (dir==='docs') report(file,'请将文件归入对应的文档子目录')
        if (markdown.test(file)) add(file)
      }
    }
  }
  for (const file of names('').filter(n=>markdown.test(n))) add(file)
  add('tests/ui/README.md')
  if (lstatSync(join(root,'docs'),{throwIfNoEntry:false})?.isDirectory()) scan('docs')
  else report('docs','缺少文档目录')
  reviewStructure(pages,dirs,warnings,report)
  let count=0
  const paras=new Map()
  for (const [file,page] of pages) {
    for (const {normalized,line} of page.paragraphs) {
      const at=file+':'+line
      if (paras.has(normalized)) warnings.push(at+' 与 '+paras.get(normalized)+' 有相同段落，建议保留一处并互链')
      else paras.set(normalized,at)
    }
    // Historical runs are evidence. Flag only explicit inventories presented as current.
    for (const [index,line] of page.prose.split('\n').entries()) {
      if (/(?:当前|现有|目前|本项目).{0,10}(?:共|共有|有|跟踪)?\s*\d+\s*(?:篇文档|个本地链接|项实现核对|个测试文件|个回归入口)/.test(line))
        warnings.push(file+':'+(index+1)+' 手工维护的当前数量容易过时，请改用检查结果或 inspect.mjs --facts')
    }
    for (const {target,line,image} of page.links) {
      if (!target || /^(?:https?:|mailto:|tel:|\/\/)/i.test(target)) continue
      const at=file+':'+line
      if (/\s/.test(target)) report(at,'链接中的空格请编码为 %20 '+target)
      let path, fragment
      try {
        const [url,...hash]=target.split('#')
        path=decodeURIComponent(url.split('?')[0])
        fragment=decodeURIComponent(hash.join('#')).normalize()
      } catch { report(at,'链接编码错误 '+target); continue }
      const dest=path ? posix.join(posix.dirname(file),path) : file
      if (/^(?:\/|\w+:)/.test(path) || !regular(dest)) { report(at,'目标缺失、为空或越界 '+target); continue }
      if (image && !/\.(?:png|jpe?g|gif|webp|svg)$/i.test(dest)) report(at,'不支持的图片 '+target)
      if (markdown.test(dest)) {
        // A referenced Skill may be the source of a decision. Only add the
        // checked file, never scan siblings or follow symbolic links.
        if (!pages.has(dest) && isSkillDocument(dest)) add(dest)
        if (!pages.has(dest)) report(at,'目标不在文档目录 '+target)
        else if (fragment && !pages.get(dest).anchors.has(fragment)) report(at,'锚点不存在 '+target)
      } else {
        resources.add(dest)
        if (!/\.(?:html?|svg|png|jpe?g|gif|webp|txt|log|csv|json|ya?ml)$/i.test(dest)) report(at,'Forma 无法直接预览 '+target)
      }
      if (image) page.images.add(dest)
      else page.out.add(dest)
      count++
    }
  }
  function requireLink(from,to) {
    if (!pages.get(from)?.out.has(to)) report(from,'缺少导航 → '+to)
  }
  function pair(a,b) { requireLink(a,b); requireLink(b,a) }
  // Task entry points must be directly discoverable from the agent instructions.
  for (const entry of ['README.md','PRODUCT.md','DESIGN.md','ARCHITECTURE.md','docs/engineering/README.md'])
    requireLink('AGENTS.md',entry)
  const collaboration='docs/collaboration/README.md'
  if (pages.has(indexPath)) {
    requireLink('AGENTS.md',indexPath)
    requireLink('docs/collaboration/SPEC 复核.md',indexPath)
  }
  const work=pages.get(contributionPath)?.contributions
  if (work) {
    requireLink('AGENTS.md',contributionPath)
    requireLink('docs/collaboration/开发与交付.md',contributionPath)
    for (const item of work.values()) {
      const decision=pages.get(indexPath)?.decisions?.get(item.decision)
      if (!decision || item.source!==decision.source)
        report(contributionPath,'关键决策标识与出处不符 '+item.key)
      if (!pages.get(item.evidence)?.prose.trim()) report(contributionPath,'缺少工程验证依据 '+item.key)
    }
    if (lstatSync(join(gitRoot,'.git'),{throwIfNoEntry:false})) {
      try {
        const history=inspectContributions(gitRoot,{staged:gitRoot!==root})
        for (const item of history.items) {
          if (item.status==='unverified') warnings.push(contributionPath+' '+item.key+' 的 Git 关联待核实，'+item.reason)
        }
      } catch { warnings.push(contributionPath+' 无法核实 Git 提交，请检查本地历史') }
    }
  }
  for (const topic of ['文档组织','文档维护','文档检查','开发与交付']) {
    const file='docs/collaboration/'+topic+'.md'
    if (!pages.has(file)) report(collaboration,'缺少协作规范 '+file)
  }
  const specIndex='docs/design-spec/README.md'
  pair('DESIGN.md',specIndex)
  if (pages.has('design-spec.md')) report('design-spec.md','重复的规范首页，请合并到 '+specIndex)
  for (const [section,home] of Object.entries(homes)) {
    const index='docs/'+section+'/README.md'
    requireLink(home,index)
    requireLink(index,section==='backlog'?'docs/engineering/README.md':home)
  }
  for (const dir of dirs) {
    if (!requiresIndex(dir)) continue
    const index=dir+'/README.md'
    if (!pages.has(index)) report(dir,'缺少 README.md')
    if (posix.dirname(dir)!=='docs') pair(posix.dirname(dir)+'/README.md',index)
  }
  const homePages=new Set([...Object.values(homes),'AGENTS.md'])
  const seen=new Set(homePages)
  for (const file of seen) for (const dest of pages.get(file)?.out || []) seen.add(dest)
  for (const [file,page] of pages) {
    if (!seen.has(file)) report(file,'从首页不可达')
    const dir=posix.dirname(file)
    if (dirs.has(dir) && requiresIndex(dir) && posix.basename(file)!=='README.md') pair(dir+'/README.md',file)
    if (file.startsWith('docs/design/')) pair(file,file.replace('docs/design/','docs/design-spec/'))
    if (file.startsWith('docs/design-spec/') && !file.startsWith('docs/design-spec/通用规范/') &&
        !pages.has(file.replace('docs/design-spec/','docs/design/'))) report(file,'缺少对应设计说明')
    if (/^docs\/(architecture|engineering)\//.test(file)) {
      const other=file.startsWith('docs/architecture/')?'docs/engineering/':'docs/architecture/'
      // A contextual reference can cross topics. Flag these for editorial review.
      for (const dest of page.out) if (dest.startsWith(other) && pages.has(dest) && !pages.get(dest).out.has(file))
        warnings.push(dest+' 缺少返回链接 → '+file)
    }
  }
  requireLink(collaboration,promptFile)
  requireLink('docs/engineering/开发与测试/README.md',acceptance)
  requireLink('ARCHITECTURE.md',diagramBase+'.html')
  if (!pages.get('ARCHITECTURE.md')?.images.has(diagramBase+'.svg'))
    report('ARCHITECTURE.md','缺少架构图图片')
  if (!pages.get('docs/engineering/README.md')?.out.has('docs/backlog/README.md'))
    warnings.push('工程记录缺少暂缓事项入口')
  checkDiagrams(read,report)
  const facts=new Map(['mac/Info.plist','service/materials.mjs','service/library.mjs'].map(path=>[path,read(path)]))
  try { projectFacts(facts) } catch (error) { report('scripts/doc-facts.mjs',error.message) }
  const guidance=currentGuidance(pages)
  const checks=checkImplementation(pages,read,report,warnings)
    +checkReadonlyDelivery(guidance,read,report)+checkProjectChoice(guidance,read,report)
  for (const path of scripts) {
    const input=read(path)
    if (!input) continue
    const result=spawnSync(process.execPath,['--input-type=module','--check'],{input,encoding:'utf8'})
    if (result.status!==0) report(path,result.error?.message || result.stderr.slice(0,240))
  }
  return {errors,warnings,summary:pages.size+' 篇文档，'+count+' 个本地链接，'+resources.size+' 个资源，'+scripts.size+' 个模块，'+checks+' 项实现核对'}
}

function run(root) {
  try {
    reportImpact(project,root!==project)
    const {errors,warnings,summary}=checkDocs(root,project)
    for (const issue of warnings) console.warn('请复核  '+issue)
    for (const issue of errors) console.error('错误  '+issue)
    console.log(summary+'，'+errors.length+' 个错误，'+warnings.length+' 项提醒')
    process.exitCode=errors.length ? 1 : 0
  } catch (e) {
    console.error('文档检查未完成  '+e.message)
    process.exitCode=1
  }
}

function staged() {
  const git=(...args)=>execFileSync('git',args,{cwd:project,encoding:'utf8'})
  const changes=git('diff','--cached','--no-renames','--name-only','-z').split('\0')
  if (!changes.some(name=>markdown.test(name) || name.startsWith('docs/') ||
    /^(?:tests|scripts|web|mac|service|skills|bin|\.githooks)\//.test(name))) return
  const temp=mkdtempSync(join(tmpdir(),'forma-docs-'))
  try {
    // Check the actual commit, including partially staged edits, without changing the worktree.
    git('checkout-index','--all','--prefix='+temp+'/')
    run(temp)
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

function monitor() {
  // Atomic saves change inodes. Poll metadata rather than keeping a file
  // descriptor open per file or relying on macOS event delivery in a sandbox.
  function snapshot(dir='') {
    const result=[]
    for (const entry of readdirSync(join(project,dir),{withFileTypes:true})) {
      const name=entry.name
      if ((name.startsWith('.') && name!=='.githooks') || name==='node_modules') continue
      const path=join(dir,name)
      if (entry.isDirectory()) {
        if (dir || ['docs','tests','scripts','web','mac','service','bin','skills','.githooks'].includes(name))
          result.push(path,...snapshot(path))
      } else if (dir || markdown.test(name)) {
        const s=lstatSync(join(project,path),{throwIfNoEntry:false})
        if (s) result.push(path,s.ino,s.mtimeMs,s.size)
      }
    }
    return result
  }
  let last
  function tick() {
    try {
      const current=JSON.stringify(snapshot())
      if (current!==last) { last=current; run(project) }
    } catch (e) {
      if (e.code!=='ENOENT') throw e
    }
  }
  tick()
  setInterval(tick,1500)
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const mode=process.argv[2]
  if (!mode) run(project)
  else if (mode==='--staged') staged()
  else if (mode==='--watch') monitor()
  else throw Error('用法  node scripts/check-docs.mjs [--watch | --staged]')
}
