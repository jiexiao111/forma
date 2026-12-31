import {createHash} from 'node:crypto'
import {posix} from 'node:path'

export const indexPath='docs/collaboration/关键决策.md'
export const indexHeader='| 日期 | 状态 | 关键决策（自动更新） |\n| --- | --- | --- |'
const keyPattern=/^[a-zA-Z0-9_-]{1,64}$/
const short=value=>typeof value==='string' && value.trim()===value && value.length>0 && value.length<=80 &&
  value.isWellFormed() && !/[\p{Cc}\p{Zl}\p{Zp}<>\[\]|\\`]/u.test(value)
export function validIndexEntry({summary,key,status,source}) {
  return short(summary) && (status===undefined || ['现行','暂缓','已替代'].includes(status)) &&
    (key===undefined || typeof key==='string' && keyPattern.test(key)) &&
    (source===undefined || typeof source==='string' && source.length>0 && source.length<=4096 &&
      /\.(md|markdown)$/i.test(source) && source.isWellFormed() && !/[\p{Cc}\\]/u.test(source) &&
      source.split('/').every(p=>p && !p.startsWith('.')))
}

const hash=value=>createHash('sha256').update(value).digest('hex').slice(0,24)
export const indexLink=source=>posix.relative(posix.dirname(indexPath),source)
  .replace(/[^\p{L}\p{M}\p{N}_./-]/gu,c=>encodeURIComponent(c).replace(/[!'()*]/g,x=>'%'+x.charCodeAt(0).toString(16)))
const invalid=()=>Error('请核对关键决策表的格式、标识和来源。')

// The link title carries the stable key. Keep hand-written introductions,
// other sections and the ordering of unrelated rows intact.
export function parseIndex(text) {
  const parts=text.split(indexHeader)
  if (parts.length!==2 || parts[0] && !parts[0].endsWith('\n') || parts[1] && !parts[1].startsWith('\n')) throw invalid()
  const rest=parts[1].split('\n').slice(1),rows=new Map(),entries=new Map()
  let n=0
  for (const row of rest) {
    if (!row.trim()) break
    const m=/^\| (\d{4}-\d{2}-\d{2}) \| (现行|暂缓|已替代) \| \[([^\]]+)\]\(([^\s()]+) "([\w-]+)"\) \|$/.exec(row)
    if (!m || !short(m[3]) || !keyPattern.test(m[5]) || rows.has(m[5]) ||
        !Number.isFinite(Date.parse(m[1])) || new Date(m[1]).toISOString().slice(0,10)!==m[1]) throw invalid()
    const source=posix.join(posix.dirname(indexPath),decodeURIComponent(m[4]))
    if (!validIndexEntry({summary:m[3],source}) || indexLink(source)!==m[4] || source===indexPath) throw invalid()
    rows.set(m[5],row)
    entries.set(m[5],{key:m[5],status:m[2],summary:m[3],source})
    n++
  }
  const footer=rest.slice(n)
  if (footer.some(line=>/^\s*\|\s*\d{4}-/.test(line))) throw invalid()
  return {rows,entries,render:()=>parts[0]+[indexHeader,...rows.values(),...footer].join('\n')}
}

export const fingerprint=row=>row ? hash(row) : null

export function addToIndex(table,{entry,base,at}) {
  const {key,status,summary,source}=entry
  const date=new Date(at)
  const day=new Date(at-date.getTimezoneOffset()*60000).toISOString().slice(0,10)
  const row='| '+day+' | '+status+' | ['+summary+']('+indexLink(source)+' "'+key+'") |'
  const old=table.rows.get(key)
  if (old?.slice(12)===row.slice(12)) return true
  if (base!==fingerprint(old)) return false
  table.rows.delete(key)
  table.rows.set(key,row)
  table.entries.set(key,{key,status,summary,source})
  return true
}

// Prefer a reviewed scenario to a landing page. Explicit AI classification
// wins. Older clients may describe a durable tradeoff without an index hint.
export function candidate(detail,names) {
  const {feature,decision,title,review,choice,change,index}=detail
  if (index===false || review?.open) return
  const sources=names.filter(n=>n!==indexPath)
  const priority=n=>/^docs\/(product|architecture|design|collaboration|backlog)\//.test(n) ? 0 :
    n.startsWith('docs/') ? 1 : 2
  const source=index?.source ?? sources.sort((a,b)=>priority(a)-priority(b))[0]
  if (index?.source && !sources.includes(source)) throw invalid()
  if (!source) return
  if (!index && (!review || !short(choice) || /润色|错别字|措辞|标点|修复断链/.test(title) ||
      /[/@=:：]|凭据|令牌|口令|密钥|密码|暂缓|待定|未决定|不确定|[?？]/.test(choice) ||
      detail.requests.some(r=>choice.includes(r.trim()) || r.includes(choice)) ||
      !(change || /默认|仅在|必须|禁止|始终|只允许|不再|权限|边界/.test(choice)))) return
  return {key:index?.key ?? hash([feature,decision,source].join('\0')),summary:index?.summary ?? choice,
    status:index?.status ?? '现行',source}
}
