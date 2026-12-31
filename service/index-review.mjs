import path from 'node:path'
import {Failure,readFile} from './library.mjs'
import {addToIndex,candidate,fingerprint,indexHeader,indexPath,parseIndex} from './decision-index.mjs'
import {addContribution,contributionCandidate,contributionHeader,contributionPath,parseContributions} from './contribution-index.mjs'

// Only a reviewed template or an existing opt-in table enables a task. Never
// create an index from a batch field or enroll a sibling during preflight.
function plannedTable(w,plan,name,header,parse) {
  const template=plan.find(p=>p.name===name)
  let text=template?.text
  if (text===undefined) {
    try { text=readFile(path.join(w.folder,name),{rejectLinks:true}).text }
    catch (error) { if (error.status!==404) throw error }
    if (!text && template?.items.length===1) text=template.items[0].after
  }
  return text?.includes(header) ? parse(text) : null
}

export function planIndex(w,plan) {
  const groups=new Map()
  for (const part of plan) {
    for (const item of part.created ? [part] : part.items) {
      if (!item.spec) continue
      if (!groups.has(item.spec)) groups.set(item.spec,[])
      groups.get(item.spec).push({name:part.name,item})
    }
  }
  const candidates=new Map()
  for (const [spec,items] of groups) {
    let entry
    try { entry=candidate(spec,items.map(p=>p.name).filter(name=>name!==contributionPath)) }
    catch { throw new Failure('请核对 SPEC 关键决策的出处。') }
    if (entry) candidates.set(spec,entry)
    else delete spec.index
  }
  const hasWork=[...groups.keys()].some(s=>s.contribution)
  if (!candidates.size && !hasWork) return
  const keys=new Set(),workKeys=new Set()
  let bytes=0
  try {
    const table=plannedTable(w,plan,indexPath,indexHeader,parseIndex)
    const work=hasWork && table && plannedTable(w,plan,contributionPath,contributionHeader,parseContributions)
    for (const [spec,items] of groups) {
      const entry=table && candidates.get(spec)
      const target={}
      if (entry) {
        if (keys.has(entry.key)) throw Error()
        keys.add(entry.key)
        spec.index=entry
        target.base=fingerprint(table.rows.get(entry.key))
      } else delete spec.index
      if (work && spec.contribution) {
        const decision=entry ?? table.entries.get(spec.contribution.decision)
        const result=contributionCandidate(spec,items.map(p=>p.name),decision,work)
        if (workKeys.has(result.key)) throw Error()
        workKeys.add(result.key)
        spec.contribution=result
        target.workBase=fingerprint(work.rows.get(result.key))
        if (!entry) {
          target.decisionBase=fingerprint(table.rows.get(decision.key))
          // A previously accepted decision can live outside this batch.
          // Its index row alone cannot attest to an unchanged original.
          if (!items.some(p=>p.name===decision.source)) {
            const source=readFile(path.join(w.folder,decision.source),{rejectLinks:true})
            if (!source.text.trim()) throw Error()
            target.sourceVersion=source.version
          }
        }
      } else delete spec.contribution
      if (entry || spec.contribution) {
        for (const {name,item} of items) item.indexTarget={name,...target}
      }
      bytes+=Buffer.byteLength(JSON.stringify(spec))*items.length
    }
  } catch { throw new Failure('请核对 SPEC 关键决策与技术贡献的出处、验证依据、唯一标识和索引表。') }
  if (bytes>2*1024*1024) throw new Failure('请核对 SPEC 的送审资料总大小。')
}

// Receipts share the document's atomic pending-record write. Never count a
// rejected, regenerated or externally changed edit as a reviewed decision.
export function indexProgress(parts=[],pending,accepted,previous,current) {
  const groups=new Set(accepted.map(s=>s.spec.group))
  const receipts=parts.map(p=>p.version===previous && groups.has(p.group) ? {...p,version:current} : p)
  const fresh=s=>s.indexTarget && !s.spec.stale && (s.reviewedVersion ?? s.key)===previous
  for (const s of accepted) {
    if (!fresh(s)) continue
    const {group,decision,count,index}=s.spec
    receipts.push({group,decision,count,entry:index,contribution:s.spec.contribution,scope:s.specScope,id:s.id,
      ...s.indexTarget,version:current,at:Date.now()})
  }
  // Applying another reviewed edit from the same batch is a known change.
  const remaining=pending.map(s=>fresh(s) && groups.has(s.spec.group) ? {...s,reviewedVersion:current} : s)
  return {decisionParts:receipts,pending:remaining}
}

const warning='正文已接受，关键决策索引未同步。请核对原文、索引表、待审改动和写入权限，修复后下次接受时重试。'
const workWarning='技术贡献索引未同步。请核对表格、待审改动和写入权限，修复后下次接受时重试。'
const expiredWarning='部分关键决策或技术贡献的原文、验证依据或索引条目已变化，未收录这些内容，请重新复核送审。'

function completeGroups(w,scope) {
  const groups=new Map()
  const members=new Set(w.owner.workspace?.members)
  for (const info of w.library.index) {
    if (!members.has(info.id)) continue
    let parts
    try { parts=w.library.decisionParts(info) }
    catch { continue } // A damaged unrelated record must not block other decisions.
    for (const part of parts) {
      if (part.scope!==scope) continue
      const key=part.group+'/'+part.decision
      if (!groups.has(key)) groups.set(key,new Map())
      groups.get(key).set(part.id,{part,info})
    }
  }
  return [...groups.values()].filter(g=>g.size===g.values().next().value.part.count)
    .map(g=>[...g.values()])
}

// Retain receipts until both writes finish. A successful first write can
// safely replay after a restart when the second file was busy or read-only.
function openTable(w,scope,staged,name,parse) {
  const file=path.join(w.folder,name)
  const {text,version}=readFile(file,{rejectLinks:true})
  const table=parse(text)
  const target=w.openDocument(path.dirname(file),path.basename(file),false,staged)
  const prior=target.synced
  return {table,save(){
    const next=table.render()
    if (text===next) return
    if (target.data.pending.length) throw Error()
    target.save({text:next,version})
    // A template can itself be part of a different incomplete decision.
    if (prior!==target.synced && target.data.decisionParts?.length) {
      target.data.decisionParts=target.data.decisionParts.map(p=>
        p.scope===scope && p.version===prior ? {...p,version:target.synced} : p)
      target.persist()
    }
  }}
}

function fresh(w,staged,entries) {
  const {entry,contribution}=entries[0].part
  const required=new Set([entry?.source,contribution?.evidence].filter(Boolean))
  for (const {info,part} of entries) {
    if (!info.path || path.relative(w.folder,info.path)!==part.name) return false
    const doc=w.openDocument(path.dirname(info.path),path.basename(info.path),false,staged)
    if (doc.id!==info.id || doc.synced!==part.version) return false
    if (required.delete(part.name) && !doc.sources.get(doc.synced).trim()) return false
  }
  return !required.size
}

function finish(w,groups) {
  const done=new Map()
  for (const entries of groups) for (const {info,part} of entries) {
    if (!done.has(info)) done.set(info,new Set())
    done.get(info).add(part.id)
  }
  for (const [info,ids] of done) {
    const doc=w.library.record(info)
    const before=doc.data.decisionParts
    doc.data.decisionParts=before.filter(p=>!ids.has(p.id))
    try { doc.persist() }
    catch (error) { doc.data.decisionParts=before; throw error }
  }
}

export function publishIndex(w,scope) {
  if (!scope) return
  const staged=[]
  try {
    const ready=completeGroups(w,scope)
    if (!ready.length) return
    const {table,save}=openTable(w,scope,staged,indexPath,parseIndex)
    const completed=[],work=[]
    let failed=false,expired=false,workFailed=false
    for (const entries of ready) {
      try {
        const {entry,base,contribution}=entries[0].part
        if (!fresh(w,staged,entries) || entry &&
            !addToIndex(table,{entry,base,at:Math.max(...entries.map(e=>e.part.at))})) expired=true
        else if (contribution) { work.push(entries); continue }
        completed.push(entries)
      } catch { failed=true }
    }
    save()
    if (work.length) {
      try {
        const results=openTable(w,scope,staged,contributionPath,parseContributions)
        const processed=[]
        for (const entries of work) {
          const {entry,contribution,workBase,decisionBase,sourceVersion}=entries[0].part
          const decision=table.entries.get(contribution.decision)
          try {
            const original=decision && readFile(path.join(w.folder,decision.source),{rejectLinks:true})
            if (decision?.status!=='现行' || !original.text.trim() ||
                !entry && fingerprint(table.rows.get(contribution.decision))!==decisionBase ||
                sourceVersion && original.version!==sourceVersion ||
                !addContribution(results.table,contribution,decision.source,workBase)) expired=true
            processed.push(entries)
          } catch { workFailed=true }
        }
        results.save()
        completed.push(...processed)
      } catch { workFailed=true }
    }
    finish(w,completed)
    if (failed || expired || workFailed) return [failed ? warning : '正文已接受。',
      expired && expiredWarning,workFailed && workWarning].filter(Boolean).join('')
  } catch { return warning }
  finally { try { w.library.discardStaged(staged) } catch { /* the acceptance already completed */ } }
}
