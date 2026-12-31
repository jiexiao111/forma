// Temporary desktop experiment only. Copy to the trial's .codex directory.
// A non-match must leave Codex's normal approval policy in charge.
import {appendFileSync,constants,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {basename,dirname,join,relative,resolve} from 'node:path'

export function target(cwd,filename,task='task') {
  if (!/^task(?:-[AB])?$/.test(task)) throw Error()
  if (!filename || /[\0\r\n]/.test(filename)) throw Error()
  const path=resolve(cwd,filename)
  const local=relative(cwd,path)
  if (!local || local==='..' || local.startsWith('../')) throw Error()
  let parent=cwd
  for (const part of local.split('/')) {
    parent=join(parent,part)
    const stat=lstatSync(parent,{throwIfNoEntry:false})
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink!==1)) throw Error()
  }
  return local.toLowerCase().startsWith(task.toLowerCase()+'/') && /\.(md|markdown)$/i.test(local)
}

export function checkPatch(input,cwd,threadId,task) {
  if (input?.hook_event_name!=='PreToolUse' || input.tool_name!=='apply_patch' ||
      input.session_id!==threadId || input.cwd!==cwd) return 'unrelated'
  const command=input.tool_input?.command
  if (typeof command!=='string') return 'unknown'
  const lines=command.trim().split(/\r?\n/)
  if (lines.shift()!=='*** Begin Patch' || lines.pop()!=='*** End Patch') return 'unknown'
  let found=false
  for (const line of lines) {
    if (!line.startsWith('*** ') || line==='*** End of File') continue
    const match=/^\*\*\* (?:(?:Update|Delete|Add) File|Move to): (.+)$/.exec(line)
    if (!match) return 'unknown'
    found=true
    if (target(cwd,match[1].trim(),task)) return 'review'
  }
  return found ? 'pass' : 'unknown'
}

export function response(verdict) {
  if (['pass','unrelated','inactive','opaque-pass'].includes(verdict)) return {}
  return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',
    permissionDecisionReason:verdict==='review' ? 'Forma 测试：Markdown 修改须先送审。' :
      verdict==='opaque-deny' ? 'Forma 测试：无法提前确定命令的写入目标。' : 'Forma 测试：无法核实操作范围。'}}
}

// Preload one fixed command. Only the trial controller changes this binding.
function binding(id) {
  if (process.argv[2]) return {threadId:process.argv[2],enabled:true}
  const multi=/^[a-f0-9-]{36}$/.test(id) && lstatSync(join(import.meta.dirname,'trial-'+id+'.json'),{throwIfNoEntry:false})
  const file=join(import.meta.dirname,multi?'trial-'+id+'.json':'trial-session.json')
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if (!stat) return null
  if (!stat.isFile() || stat.nlink!==1 || stat.size>512) throw Error()
  const b=JSON.parse(readFileSync(file,'utf8'))
  if (multi && (b.threadId!==id || !/^task-[AB]$/.test(b.task))) throw Error()
  if (typeof b.enabled!=='boolean' || (b.strict!==undefined && typeof b.strict!=='boolean')) throw Error()
  return b
}

function evaluate(input,cwd,commandCheck) {
  const b=binding(input?.session_id)
  if (!b) return 'unrelated'
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(b.threadId)) throw Error()
  if (input.session_id!==b.threadId || input.hook_event_name!=='PreToolUse' ||
      (input.tool_name!=='apply_patch' && !(commandCheck && input.tool_name==='Bash'))) return 'unrelated'
  if (realpathSync(process.cwd())!==cwd || input.cwd!==cwd) throw Error()
  if (!b.enabled) return 'inactive'
  if (input.tool_name==='Bash') return commandCheck(input.tool_input?.command,cwd,b.strict)
  return checkPatch(input,cwd,b.threadId,b.task)
}

export function runTrial(commandCheck) {
  let result='unknown'
  try {
    const cwd=dirname(import.meta.dirname)
    if (basename(import.meta.dirname)!=='.codex' || !/^forma-session-probe-[a-zA-Z0-9]+$/.test(basename(cwd))) throw Error()
    const input=JSON.parse(readFileSync(0,'utf8'))
    result=evaluate(input,cwd,commandCheck)
    if (result!=='unrelated') {
      // No patch contents, conversation text or paths in the diagnostic trace.
      appendFileSync(join(import.meta.dirname,'trial-events.jsonl'),
        JSON.stringify({turn:input.turn_id,tool:input.tool_name,result})+'\n',
        {flag:constants.O_APPEND|constants.O_WRONLY|constants.O_CREAT|constants.O_NOFOLLOW,mode:0o600})
    }
  } catch { result='unknown' }
  process.stdout.write(JSON.stringify(response(result)))
}

if (import.meta.main) runTrial()
