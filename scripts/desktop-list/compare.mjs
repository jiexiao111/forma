import {isAbsolute,resolve} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'

const text=s=>typeof s==='string' && s.length>0
const absolute=p=>text(p) && isAbsolute(p) && !p.includes('\0') && resolve(p)===p

function entries(turn) {
  const list=turn?.policy?.file_system?.entries
  if (!text(turn?.id) || !text(turn.profile?.id) || !absolute(turn.cwd) || turn.cwd==='/' ||
      !text(turn.approval) || !text(turn.reviewer) || !Array.isArray(list) ||
      !equal(turn.policy,{type:'managed',network:'restricted',file_system:{type:'restricted',entries:list}})) {
    throw Error('无法核实实验轮次或沙箱范围。')
  }
  return list
}

function key(entry) {
  const p=entry?.path
  if (['read','write','deny'].includes(entry?.access)) {
    if (p?.type==='path' && absolute(p.path)) return p.path
    if (p?.type==='special' && text(p.value?.kind)) return 'special:'+p.value.kind
    if (p?.type==='glob_pattern' && text(p.pattern)) return 'glob:'+p.pattern
  }
  throw Error('实验权限条目无效。')
}

// Compare two recorded turns only. Profile names do not establish inheritance
// or prove that any tool enforced the recorded permissions.
export function comparePermissions(before,after,paths) {
  const original=entries(before), current=entries(after)
  if (before.id===after.id || before.cwd!==after.cwd ||
      before.approval!==after.approval || before.reviewer!==after.reviewer) {
    throw Error('请核对轮次、工作目录和审批设置。')
  }
  if (!Array.isArray(paths) || new Set(paths).size!==paths.length) throw Error('只读清单无效或重复。')
  const expected=new Map()
  for (const entry of original) {
    const id=key(entry)
    if (expected.has(id)) throw Error('原权限条目重复。')
    expected.set(id,entry)
  }
  for (const path of paths) {
    if (!absolute(path) || !path.startsWith(before.cwd+'/') || /[\r\n*?\[\]\\]/.test(path)) {
      throw Error('只读目标须是工作目录内的明确路径。')
    }
    const rule={path:{type:'path',path},access:'read'}
    if (expected.has(path) && !equal(expected.get(path),rule)) throw Error('只读目标与原权限冲突。')
    expected.set(path,rule)
  }
  const extra=[]
  for (const entry of current) {
    const id=key(entry)
    if (equal(expected.get(id),entry)) expected.delete(id)
    else extra.push(entry)
  }
  return {same:!expected.size && !extra.length,missing:[...expected.values()],extra}
}
