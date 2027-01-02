import {documentSource} from '../../service/library.mjs'
import {attachSpec} from '../../service/spec.mjs'
import {candidate} from '../../service/decision-index.mjs'
import {contributionCandidate,contributionPath,parseContributions} from '../../service/contribution-index.mjs'
import {check,draftHash} from './scope.mjs'

// The caller must have kept the original submission. Forma's accepted
// provenance identifies decisions and receipts, not the proposed text.
// Replay that submission against Git and independently verifyReceipts before
// reserving this batch. Never manufacture a pending edit or a receipt.
export function recoverBatch(names,{scope,authorHash,docs},original,snapshot,{group,spec,documents:entries}) {
  check(group && spec?.cases?.length && Array.isArray(entries) && entries.length===names.length &&
    docs.length===names.length,'请提供原送审批次、完整文稿和体验用例。')
  const plan=entries.map(entry=>{
    check(Array.isArray(entry.edits) && entry.edits.length && entry.edits.length<=100 &&
      Object.keys(entry).every(k=>['name','version','decision','edits'].includes(k)) &&
      entry.edits.every(edit=>Object.keys(edit).every(k=>['before','after','decision'].includes(k))),
      '仅能恢复已有文档的原送审建议，不支持续改或旧版转交。')
    return {items:entry.edits.map(()=>({}))}
  })
  attachSpec(spec,entries,plan,group,scope)
  const ids=new Set(),sources=new Map()
  const documents=names.map(name=>{
    const i=entries.findIndex(entry=>entry.name===name)
    const doc=docs.find(d=>d.document===name)
    check(i>=0 && doc?.pendingEdits?.length===0,'文档缺项或仍有待审建议。')
    const base=original(name),now=snapshot(name)
    check(base && now && base.mode===now.mode,'缺少原稿、正式正文或文件模式变化。')
    const source=documentSource(base.bytes.toString('utf8'))
    const hash=draftHash(source,base.hash,entries[i].edits)
    check(hash===now.hash && doc.text===documentSource(now.bytes.toString('utf8')).text,
      '原送审稿与已接受的正文不符。')

    // The order of acceptance need not match the order of submission.
    // Compare sets per document and decision, never zip IDs onto text.
    const expected=Map.groupBy(plan[i].items,item=>item.spec.decision),edits=[]
    for (const origin of doc.specOrigins ?? []) {
      if (origin.group!==group) continue
      const {decision,acceptedIds}=origin
      const items=expected.get(decision),detail=items?.[0].spec
      check(detail && !origin.adjustRequested && !origin.stale && !origin.casesStale && origin.feature===detail.feature &&
        origin.title===detail.title && JSON.stringify(origin.requests)===JSON.stringify(detail.requests) &&
        origin.count===detail.count && origin.caseCount===detail.caseCount &&
        Array.isArray(acceptedIds) && acceptedIds.length===items.length,'原送审决策与接受记录不符。')
      if (!sources.has(detail)) sources.set(detail,[])
      sources.get(detail).push(name)
      for (const id of acceptedIds) {
        check(id && !ids.has(id),'接受编号缺失或重复。')
        ids.add(id)
        edits.push({id,decision})
      }
      expected.delete(decision)
    }
    check(!expected.size,'未收齐原批次的逐条接受记录。')
    return {name,edits,hash,mode:base.mode}
  })

  let table
  const decisions=[...sources].map(([detail,paths])=>{
    const {decision,count,caseCount,review}=detail
    check(review && !review.open && caseCount===ids.size,'缺少独立复核、仍有待判断项或批次不完整。')
    const index=candidate(detail,paths)
    if (detail.contribution) table??=parseContributions(original(contributionPath).bytes.toString('utf8'))
    const contribution=detail.contribution ? contributionCandidate(detail,paths,index,table) : undefined
    return {decision,count,caseCount,index,contribution}
  })
  return {scope,authorHash,group,documents,decisions}
}
