import {DatabaseSync} from 'node:sqlite'
import {basename,join,resolve} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'

export function readPolicy(home,threadId) {
  const db=new DatabaseSync(join(home,'state_5.sqlite'),{readOnly:true})
  try {
    return db.prepare(`SELECT id,cwd,project_id,approval_mode,sandbox_policy,archived
      FROM threads WHERE id=?`).get(threadId)
  } finally { db.close() }
}

const absolute=p=>typeof p==='string' && p.startsWith('/') && !p.includes('\0') && resolve(p)===p
const special=(kind,access)=>({path:{type:'special',value:{kind}},access})
const file=(path,access)=>({path:{type:'path',path},access})
export const protectedNames=Object.freeze(['.git','.agents','.codex','.aws'])

// A saved rule is necessary but does not prove the active turn enforces it.
export function checkedPolicy(row,{threadId,cwd,projectId,paths,baseline},{beforeDesktop=false}={}) {
  if (!threadId || row?.id!==threadId || row.archived!==0 || row.cwd!==cwd ||
      !absolute(cwd) || cwd==='/' || projectId===undefined || row.project_id!==projectId ||
      row.approval_mode!=='on-request' || typeof row.sandbox_policy!=='string') {
    throw Error('测试会话、工程、目录或审批方式不符。')
  }
  if (!Array.isArray(paths) || paths.some(p=>!absolute(p) || !p.startsWith(cwd+'/')) ||
      new Set(paths).size!==paths.length) throw Error('只读清单路径无效或重复。')

  const policy=JSON.parse(row.sandbox_policy)
  const entries=policy?.file_system?.entries
  if (!Array.isArray(entries) || !equal(policy,{type:'managed',network:'restricted',
    file_system:{type:'restricted',entries}})) throw Error('测试沙箱范围不符。')
  const visual=entries.find(e=>e?.access==='write' && e.path?.type==='path' &&
    e.path.path!==cwd)?.path.path
  // The creating app-server has only the project. Desktop adds its private
  // output root and that root's four read rules when starting the first turn.
  const roots=[cwd]
  if (!beforeDesktop || visual!==undefined) {
    if (!absolute(visual) || !/^\/Users\/[^/]+\/\.codex\/visualizations\/\d{4}\/\d{2}\/\d{2}\/[^/]+$/.test(visual) ||
        basename(visual)!==threadId || paths.some(p=>p===visual || visual.startsWith(p+'/'))) {
      throw Error('会话可视化目录不符。')
    }
    roots.push(visual)
  }
  const identity={threadId,cwd,projectId,visual}
  if (baseline && !equal(identity,baseline.identity)) throw Error('测试基线与当前会话不符。')

  // Require all four explicit reads per root. They do not reproduce
  // the built-in skip metadata. Compare the native profile separately.
  const required=[special('root','read'),special('slash_tmp','write'),special('tmpdir','write'),
    ...roots.map(dir=>file(dir,'write')),
    ...roots.flatMap(dir=>protectedNames.map(name=>file(join(dir,name),'read')))]
  const pending=new Set(paths)
  for (const entry of entries) {
    const p=entry?.path?.path
    if (pending.has(p) && equal(entry,file(p,'read'))) {
      pending.delete(p)
      continue
    }
    const i=required.findIndex(expected=>equal(expected,entry))
    if (i<0) throw Error('发现意外或重复的权限条目。')
    required.splice(i,1)
  }
  if (required.length) throw Error('原有权限条目缺失。')
  if (baseline) {
    const targets=new Set(paths)
    if (baseline.paths.some(p=>!targets.has(p) || pending.has(p))) throw Error('原有只读保护已丢失。')
  }
  if (pending.size) return null
  return Object.freeze({identity:Object.freeze(identity),paths:Object.freeze([...paths].sort())})
}
