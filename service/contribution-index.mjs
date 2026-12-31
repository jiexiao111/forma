import {posix} from 'node:path'
import {fingerprint,indexLink,indexPath,validIndexEntry} from './decision-index.mjs'

export const contributionPath='docs/collaboration/技术贡献.md'
export const contributionHeader='| 工程贡献（自动更新） | 关键决策 | 验证依据 | Git |\n| --- | --- | --- | --- |'
const invalid=()=>Error('请核对技术贡献的摘要、标识、关键决策和工程依据。')
const engineering=path=>typeof path==='string' && path.startsWith('docs/engineering/') &&
  path.endsWith('.md') && !path.endsWith('/README.md')

export function validContribution({summary,key,decision,evidence}) {
  return validIndexEntry({summary,key,source:evidence}) && validIndexEntry({summary,key:decision}) &&
    (evidence===undefined || engineering(evidence)) &&
    !/(?:https?:\/\/|(?:^|\s)~?\/|\/Users\/|[\w.-]+@[\w.-]+\.|(?:密码|密钥|令牌|token)\s*[=:：])/i.test(summary)
}

// Keep the engineering result separate from its two sources. Link titles are
// stable identifiers, never executable Git revisions supplied by the model.
export function parseContributions(text) {
  const parts=text.split(contributionHeader)
  if (parts.length!==2 || parts[0] && !parts[0].endsWith('\n') || parts[1] && !parts[1].startsWith('\n')) throw invalid()
  const rest=parts[1].split('\n').slice(1),rows=new Map(),entries=new Map()
  const file=href=>{
    const path=posix.join(posix.dirname(contributionPath),decodeURIComponent(href))
    if (indexLink(path)!==href || path===contributionPath || path===indexPath) throw invalid()
    return path
  }
  for (const row of rest) {
    if (!row.trim()) break
    const m=/^\| ([^|]+) \| \[决策\]\(([^\s()]+) "([\w-]+)"\) \| \[验证\]\(([^\s()]+) "([\w-]+)"\) \| (自动|[0-9a-f]{7,40}) \|$/.exec(row)
    if (!m) throw invalid()
    const [,summary,link,decision,proof,key,git]=m
    const entry={key,summary,decision,source:file(link),evidence:file(proof),git}
    if (rows.has(key) || !validContribution(entry) || !validIndexEntry(entry)) throw invalid()
    entries.set(key,entry)
    rows.set(key,row)
  }
  const footer=rest.slice(rows.size)
  if (footer.some(line=>/^\s*\|/.test(line))) throw invalid()
  return {rows,entries,render:()=>parts[0]+[contributionHeader,...rows.values(),...footer].join('\n')}
}

export function contributionCandidate(spec,names,decision,table) {
  const hint=spec.contribution
  const proofs=[...new Set(names.filter(engineering))]
  const evidence=hint.evidence ?? (proofs.length===1 ? proofs[0] : undefined)
  if (!decision || decision.status!=='现行' || hint.decision && hint.decision!==decision.key ||
      !evidence || !proofs.includes(evidence) || decision.source===contributionPath) throw invalid()
  const key=hint.key ?? fingerprint([spec.feature,spec.decision,decision.key,evidence].join('\0'))
  const old=table.entries.get(key)
  if (old && old.decision!==decision.key) throw invalid()
  return {key,summary:hint.summary,decision:decision.key,evidence}
}

export function addContribution(table,entry,source,base) {
  const {summary,decision,evidence,key}=entry
  const old=table.entries.get(key)
  if (old && old.source===source && old.evidence===evidence &&
      old.decision===decision && old.summary===summary) return true
  if (fingerprint(table.rows.get(key))!==base) return false
  const row='| '+summary+' | [决策]('+indexLink(source)+' "'+decision+'") | [验证]('+indexLink(evidence)+' "'+key+'") | 自动 |'
  table.rows.set(key,row)
  table.entries.set(key,{...entry,source,git:'自动'})
  return true
}
