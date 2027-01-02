import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {merge,proposals} from '../../service/review.mjs'
import {documentBody,documentSource} from '../../service/library.mjs'
import {isSkillDocument} from '../skill-document.mjs'
import {indexPath,parseIndex} from '../../service/decision-index.mjs'
import {contributionPath,parseContributions} from '../../service/contribution-index.mjs'

export const digest=data=>createHash('sha256').update(data).digest('hex')
const tables=[[indexPath,parseIndex,'index'],[contributionPath,parseContributions,'contribution']]

export function check(ok,message) {
  if (!ok) throw Error(message)
}

function documentPath(name) {
  return /^(?:docs\/.+|[^/]+)\.(md|markdown)$/i.test(name) || isSkillDocument(name)
}

// Paths always come from an explicit operator list. No globbing or implicit
// inclusion of files that became dirty between preparation and acceptance.
export function validateNames(documents,files) {
  check(Array.isArray(documents) && documents.length && documents.length<=100 && Array.isArray(files),'请列出同批文档和本功能文件。')
  const seen=new Set([indexPath,contributionPath].map(p=>p.toLowerCase()))
  for (const [list,doc] of [[documents,true],[files,false]]) for (const name of list) {
    check(typeof name==='string' && !/[\\:\p{C}]/u.test(name) &&
      !name.split('/').some(part=>!part || part.startsWith('.') || part==='node_modules' || part!==part.trim()) &&
      (doc ? documentPath(name) :
        /^(?:scripts|service|mac|tests|web|skills|bin|docs)\//.test(name) &&
        !/\.(md|markdown|pem|key|p12|mobileprovision)$/i.test(name)), '交付清单中有无效或越界路径。')
    const key=name.normalize().toLowerCase()
    check(!seen.has(key),'重复文件或手工指定了自动索引。')
    seen.add(key)
  }
}

export function readLocal(root,name) {
  let path=root
  for (const part of name.split('/')) {
    path=join(path,part)
    const stat=lstatSync(path,{throwIfNoEntry:false})
    if (!stat) return null
    check(path===join(root,name) ? stat.isFile() : stat.isDirectory(),'不能交付符号链接或特殊文件。')
  }
  const bytes=readFileSync(path)
  return {bytes,hash:digest(bytes),mode:lstatSync(path).mode & 0o111 ? '100755':'100644'}
}

export function readPending(names) {
  const call=(...args)=>{
    try {
      return JSON.parse(execFileSync('/Applications/Forma.app/Contents/Resources/bin/forma',args,
        {encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:32*1024*1024,timeout:30000}))
    } catch { throw Error('无法读取 Forma，请核对原会话、任务和应用版本。') }
  }
  const {scope,kind}=call('documents')
  check(kind==='ordinary' && scope && process.env.CODEX_THREAD_ID,'请在原普通会话、已绑定任务中登记。')
  const result=call('read','--scope',scope,...names)
  check(result.scope===scope && result.kind===kind,'送审任务已变化。')
  return {scope,authorHash:digest(process.env.CODEX_THREAD_ID),docs:result.documents ?? [result]}
}

// Resolve all edits against the same original, including BOM and line endings.
export function draftHash(source,version,edits) {
  const {text}=source
  const changes=proposals(edits.map(({before,after})=>({key:version,before,after})),new Map([[version,text]]))
  const next=merge(text,changes.map(c=>({...c,start:c.offset,end:c.offset+c.before.length,current:c.before})))
  check(next!==text && next.trim(),'拟稿为空或未改变正文。')
  return digest(documentBody(next,source))
}

// Keep hashes, IDs and public index entries only, never the request, feedback
// notes, or manuscript.
export function sealBatch(names,{scope,authorHash,docs},snapshot) {
  const decisions=new Map(),ids=new Set()
  let group
  check(docs.length===names.length,'待审文档数量不符。')
  const documents=names.map(name=>{
    const doc=docs.find(d=>d.document===name)
    check(doc?.pendingEdits?.length,'文档缺少本次待审建议。')
    const {text,version,pendingEdits}=doc
    const original=snapshot(name)
    // Forma's version is scoped to the document ID, not a Git blob ID or
    // the SHA of the bytes. Compare the exact normalized source instead.
    const source=original && documentSource(original.bytes.toString('utf8'))
    check(source && source.text===text,'Forma 与本工作树的原稿不同。')
    const edits=pendingEdits.map(({id,spec,conflict})=>{
      group??=spec?.group
      check(group && spec?.group===group && !ids.has(id) && !conflict && !spec.stale && !spec.incomplete &&
        !spec.casesStale,'批次混杂、缺项、过期或有冲突。')
      check(spec.review?.expected && spec.review.findings && !spec.review.open &&
        spec.cases?.length && spec.feedback?.length===spec.cases.length &&
        spec.feedback.every(item=>item===null || ['ok','skip'].includes(item.result)),'需独立复核或处理用户反馈。')
      ids.add(id)
      const {decision,count,caseCount,index,contribution}=spec
      const summary={decision,count,caseCount,index,contribution}
      const saved=decisions.get(decision)
      if (saved) {
        check(JSON.stringify(saved.summary)===JSON.stringify(summary),'同一决策的范围或索引预告不一致。')
        saved.total++
      } else decisions.set(decision,{summary,total:1})
      return {id,decision}
    })
    check(new Set(edits.map(e=>e.decision)).size<=20,'单篇决策超出回执保留范围。')
    return {name,edits,hash:draftHash(source,version,pendingEdits),mode:original.mode}
  })
  for (const {summary,total} of decisions.values())
    check(summary.count===total && summary.caseCount===ids.size,'必须在接受前登记完整批次。')
  return {scope,group,authorHash,documents,decisions:[...decisions.values()].map(d=>d.summary)}
}

// Dates and acceptance order may differ. Remove only the announced keys and
// require every other byte (including the table header and footer) to match.
export function verifyTables(plan,base,read) {
  const changes=[]
  for (const [name,parse,key] of tables) {
    const expected=plan.decisions.map(d=>d[key]).filter(Boolean)
    if (!expected.length) continue
    const prev=base(name),now=read(name)
    check(prev && now && prev.mode===now.mode,'索引缺失或文件模式变化。')
    const before=parse(prev.bytes.toString('utf8')),after=parse(now.bytes.toString('utf8'))
    for (const entry of expected) {
      const row=after.entries.get(entry.key)
      check(row && Object.entries(entry).every(([k,v])=>row[k]===v),'索引未收齐或条目不符合预告。')
      if (key==='contribution') {
        const decision=parseIndex(read(indexPath).bytes.toString('utf8')).entries.get(row.decision)
        check(decision?.status==='现行' && decision.source===row.source &&
          (before.rows.get(entry.key)===after.rows.get(entry.key) || row.git==='自动'),'技术贡献与关键决策不匹配。')
      }
      before.rows.delete(entry.key)
      after.rows.delete(entry.key)
    }
    check(before.render()===after.render(),'索引含有其他改动，需人工拆分。')
    if (prev.hash!==now.hash) changes.push({name,hash:now.hash,mode:now.mode})
  }
  return changes
}

export const indexFiles=decisions=>tables.filter(([, ,k])=>decisions.some(d=>d[k])).map(([name])=>name)
