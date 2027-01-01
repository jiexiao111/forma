import {Failure} from './failure.mjs'
import {validIndexEntry} from './decision-index.mjs'
import {validContribution} from './contribution-index.mjs'

function requireField(ok,field) {
  if (!ok) throw new Failure('请核对 SPEC 的'+field+'。')
}

function fields(value,allowed) {
  requireField(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).every(key=>allowed.includes(key)),'字段')
}
function text(value,field,max=2000) {
  requireField(typeof value==='string' && value.trim() && value.isWellFormed() &&
    !value.includes('\0') && value.length<=max,field)
}

// Original messages are excerpts supplied by the submitting session. Never
// infer them from a patch, silently shorten them or treat a note as approval.
export function validateSpec(spec) {
  fields(spec,['feature','requests','constraints','decisions','cases'])
  const {feature,requests,constraints,decisions,cases}=spec
  text(feature,'功能名称',160)
  requireField(Array.isArray(requests) && requests.length && requests.length<=16,'用户原话')
  for (const message of requests) text(message,'用户原话',16000)
  requireField(requests.join('').length<=16000,'原话总长度')
  if (constraints!==undefined) text(constraints,'已确认约束')
  // Older submissions and non-product edits need no interactive walkthrough.
  if (cases!==undefined) {
    requireField(Array.isArray(cases) && cases.length>=1 && cases.length<=3,'体验用例数量')
    const seen=new Set()
    for (const item of cases) {
      fields(item,['action','expected'])
      text(item.action,'体验操作',300)
      text(item.expected,'体验预期',300)
      const key=JSON.stringify([item.action.trim(),item.expected.trim()])
      requireField(!seen.has(key),'重复体验用例')
      seen.add(key)
    }
  }
  requireField(Array.isArray(decisions) && decisions.length && decisions.length<=50,'决策列表')
  const ids=new Set()
  for (const entry of decisions) {
    fields(entry,['id','title','choice','change','limit','evidence','review','index','contribution'])
    const {id,title,review}=entry
    requireField(typeof id==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && !ids.has(id),'决策编号')
    ids.add(id)
    text(title,'决策名称',160)
    for (const key of ['choice','change','limit','evidence']) if (entry[key]!==undefined) text(entry[key],key)
    if (review!==undefined) {
      fields(review,['expected','findings','open','gap'])
      text(review.expected,'独立预期')
      text(review.findings,'复核发现')
      if (review.open!==undefined) text(review.open,'待判断事项')
      if (review.gap!==undefined) text(review.gap,'验证缺口')
    }
    if (entry.index!==undefined && entry.index!==false) {
      fields(entry.index,['summary','status','source','key'])
      requireField(review && !review.open && validIndexEntry(entry.index),'关键决策复核、摘要、状态、出处或标识')
    }
    if (entry.contribution!==undefined && entry.contribution!==false) {
      fields(entry.contribution,['summary','key','decision','evidence'])
      requireField(review && !review.open && entry.evidence && validContribution(entry.contribution),'技术贡献、独立复核和验证依据')
      const metrics=value=>value.normalize('NFKC').replace(/\s+(?=%)/g,'').match(/\d+(?:\.\d+)?%/g)??[]
      const proofs=metrics(entry.evidence)
      requireField(metrics(entry.contribution.summary).every(value=>proofs.includes(value)),'技术贡献中的百分比依据')
    }
  }
  return spec
}

// A submission is one feature. Group identities come from the service, not
// titles, dates or an ID chosen by a different conversation.
export function attachSpec(spec,entries,plan,group,scope) {
  const pool=new Map(),counts=new Map()
  if (spec!==undefined) {
    const {decisions,...common}=validateSpec(spec)
    for (const {id,...detail} of decisions) pool.set(id,{group,...common,decision:id,...detail})
  }
  let bytes=0
  for (const [i,entry] of entries.entries()) {
    const edits=plan[i].created ? [{}] : entry.edits
    for (const [j,edit] of edits.entries()) {
      const id=edit.decision===undefined ? entry.decision : edit.decision
      if (spec===undefined && id===undefined) continue
      requireField(pool.has(id) && (entry.decision===undefined || entry.decision===id) &&
        !plan[i].legacy && (!plan[i].created || entry.text.length),'建议与决策的对应关系')
      const detail=pool.get(id)
      // Bound the expanded size as each file is independently persisted.
      bytes+=Buffer.byteLength(JSON.stringify(detail))
      requireField(bytes<=2*1024*1024,'送审资料总大小')
      counts.set(id,(counts.get(id)??0)+1)
      const item=plan[i].created ? plan[i] : plan[i].items[j]
      Object.assign(item,{specScope:scope,spec:detail})
    }
  }
  requireField(counts.size===pool.size,'未关联的决策')
  for (const [id,detail] of pool) {
    detail.count=counts.get(id)
    if (detail.cases) {
      detail.caseCount=plan.reduce((sum,item)=>sum+(item.created ? 1 : item.items.length),0)
      detail.feedback=detail.cases.map(()=>null)
    }
  }
}

// Ordinary continuations have no fresh review. An explicit new submission
// must retain the original wording before appending later clarifications.
export function continueSpec(item,old,covered) {
  if (!old.spec) return
  if (covered && (old.spec.group!==covered.group || old.spec.decision!==covered.decision)) {
    throw new Failure('不能用一条建议覆盖多个待审决策，请分开提交。',409)
  }
  if (!item.spec) {
    item.specScope=old.specScope
    item.spec={...old.spec,stale:true}
  } else if (item.specScope!==old.specScope ||
      !old.spec.requests.every((line,i)=>line===item.spec.requests[i])) {
    throw new Failure('续改请保留原始需求和更正顺序，不同决策请分开提交。',409)
  } else if (old.spec.constraints && old.spec.constraints!==item.spec.constraints && !item.spec.change) {
    throw new Failure('已确认约束有变化，请在决策的 change 中说明原约定与新行为。',409)
  }
}

export function reviewSpec(item,scope,version) {
  if (!item.spec || item.specScope!==scope) return
  return {...item.spec,...(item.key===version ? {} : {stale:true})}
}

// Named reads must not open non-requested siblings just to check a decision.
// Be conservative when the caller has not retrieved the entire group.
export function checkSpecGroups(items,partial=false) {
  const groups=new Map(),features=new Map()
  for (const {spec} of items) {
    if (!spec) continue
    const key=spec.group+'/'+spec.decision
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push(spec)
    if (spec.cases) {
      if (!features.has(spec.group)) features.set(spec.group,[])
      features.get(spec.group).push(spec)
    }
  }
  for (const group of groups.values()) {
    const incomplete=group.some(s=>s.count!==group.length)
    if (incomplete || group.some(s=>s.stale)) {
      for (const s of group) {
        s.stale=true
        if (partial && incomplete) s.incomplete=true
      }
    }
  }
  // A use case spans a feature. A missing decision invalidates the walkthrough,
  // even when each of the remaining decisions is individually complete.
  for (const feature of features.values()) {
    if (feature.some(s=>s.caseCount!==feature.length || s.stale)) {
      for (const s of feature) s.casesStale=true
    }
  }
}

// Keep accepted provenance out of Markdown. Returning a document to a
// different task or reading it from another chat must not reveal old quotes.
export function rememberOrigins(history=[],accepted) {
  const origins=history.slice()
  for (const {id,spec,specScope,author,submittedAt} of accepted) {
    if (!spec || !author || !specScope) continue
    const {group,feature,requests,decision,title,count,caseCount}=spec
    const i=origins.findIndex(o=>o.scope===specScope && o.author===author &&
      o.group===group && o.decision===decision)
    // Document.replacePending can roll back to history. Never mutate a saved
    // object or its IDs, even on subsequent accepts of the same decision.
    const origin=i<0 ? {scope:specScope,author,submittedAt,group,feature,requests,decision,title,
      count,caseCount,acceptedIds:[]} : {...origins[i]}
    // Old provenance lacks individual receipts. Do not infer them from text.
    if (origin.acceptedIds && id && !origin.acceptedIds.includes(id)) origin.acceptedIds=[...origin.acceptedIds,id]
    if (spec.feedback?.some(f=>f?.result==='adjust')) origin.adjustRequested=true
    if (spec.stale || spec.casesStale) origin.stale=true
    if (i<0) origins.push(origin)
    else origins[i]=origin
  }
  return origins.slice(-20)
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
