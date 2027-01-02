// Keep request digests, never the manuscript or the conversation. A later
// submission must extend the same request, not merely reuse the branch name.
import {check,digest,indexFiles,verifyTables} from './scope.mjs'

// A later round can undo an accepted edit. Keep its receipts, but use the
// same net change set for the commit, its dependents and post-merge sync.
export function changedDocuments(plan,base) {
  return plan.documents.filter(doc=>{
    if (!doc.history?.length) return true
    const original=base(doc.name)
    return original?.hash!==doc.hash || original.mode!==doc.mode
  })
}

export function requestChain(data) {
  const requests=data.docs.find(d=>d.pendingEdits.length)?.pendingEdits[0]?.spec?.requests
  return requests?.map(line=>digest(line))
}

export function revise(prior,batch,data,original,snapshot,local) {
  check(batch.group!==prior.group && batch.scope===prior.scope && batch.authorHash===prior.authorHash,
    '请在原会话、原任务送审新一轮建议。')
  const docs=new Map(data.docs.map(doc=>[doc.document,doc]))
  check(prior.documents.every(d=>docs.has(d.name)),'续改缺少前一轮文档。')
  const accepted=prior.documents.filter(d=>d.edits.length).map(d=>{
    const origins=docs.get(d.name).specOrigins?.filter(o=>o.group===prior.group) ?? []
    return origins.length>0
  })
  check(accepted.every(Boolean) || accepted.every(x=>!x),'前一轮只接受了部分文档。')
  const complete=accepted.every(Boolean)
  const chain=prior.requestHashes ?? docs.get(prior.documents[0].name).specOrigins
    ?.find(o=>o.group===prior.group)?.requests.map(line=>digest(line))
  check(chain?.length && chain.every((hash,i)=>hash===batch.requestHashes?.[i]) &&
    batch.decisions.some(d=>prior.decisions.some(old=>old.decision===d.decision)),
    '新一轮未保留原需求或决策。')

  // A pending revision can be superseded, but its proposed text is never a
  // valid source until every receipt exists. Keep accepted, untouched pages.
  for (const old of prior.documents) {
    const next=batch.documents.find(d=>d.name===old.name)
    const acceptedPage=complete || !old.edits.length
    const expected=acceptedPage ? old : old.basis ?? original(old.name)
    const file=snapshot(old.name)
    check(file && (file.hash===expected?.hash && file.mode===expected.mode ||
      !expected && !file.bytes.length),'前一轮正文与登记不符 '+old.name)
    const history=[...(old.history ?? [])]
    if (complete && old.edits.length) history.push({group:prior.group,edits:old.edits})
    if (!next) {
      check(acceptedPage && !docs.get(old.name).pendingEdits.length,'续改遗漏尚未接受的文档。')
      batch.documents.push({...old,history,edits:[]})
    } else if (history.length) {
      const count=edits=>new Set(edits.map(edit=>edit.decision)).size
      check(history.reduce((n,h)=>n+count(h.edits),count(next.edits))<=20,
        '续改超出单篇接受回执保留范围 '+old.name)
      next.history=history
    }
  }
  const previous=complete ? prior.decisions : prior.acceptedDecisions ?? []
  verifyTables({decisions:previous},original,local)
  batch.acceptedDecisions=previous
  const tables=new Set(indexFiles(previous))
  for (const old of previous) {
    const current=batch.decisions.find(d=>d.decision===old.decision)
    const saved={decision:old.decision}
    for (const kind of ['index','contribution']) {
      const entry=old[kind]
      if (entry && !batch.decisions.some(d=>d[kind]?.key===entry.key)) saved[kind]=entry
    }
    if (!saved.index && !saved.contribution) continue
    if (current && !(saved.index && current.index || saved.contribution && current.contribution))
      Object.assign(current,saved)
    else batch.decisions.push(saved)
  }
  return tables
}
