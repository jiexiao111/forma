// Only for the disposable desktop trial. Hook trust is granted by the user in Codex.
import {lstatSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {basename,join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as equal} from 'node:util'

function trial(cwd,shell) {
  const tag=/^forma-session-probe-([a-zA-Z0-9]+)$/.exec(basename(cwd))?.[1]
  const dir=join(cwd,'.codex')
  if (!tag || ![cwd,process.execPath].every(p=>/^\/[a-zA-Z0-9_./-]+$/.test(p)) ||
      realpathSync(dir)!==dir || !lstatSync(dir).isDirectory()) throw Error('仅支持临时测试工程。')
  const scripts=['patch-hook.mjs']
  if (shell) scripts.push('command-hook.mjs')
  const source=join(dir,'hooks.json')
  const command=process.execPath+' '+join(dir,scripts.at(-1))
  const matcher=shell?'^(apply_patch|Bash)$':'^apply_patch$'
  const statusMessage=shell?'Forma 临时测试 · 检查补丁与命令':'Forma 临时测试 · 仅检查 Markdown 补丁'
  const definition={description:'Forma 桌面实测，仅限临时工程 '+tag,
    hooks:{PreToolUse:[{matcher,hooks:[{type:'command',command,timeout:5,statusMessage,onFailure:'block'}]}]}}
  return {dir,scripts,matcher,source,command,definition,binding:join(dir,'trial-session.json')}
}

const code=name=>readFileSync(new URL(name,import.meta.url),'utf8')
const exclusive={flag:'wx',mode:0o600}

export function prepareHook(cwd,{shell=false}={}) {
  const {dir,scripts,source,definition}=trial(cwd,shell)
  if ([source,...scripts.map(name=>join(dir,name))].some(p=>lstatSync(p,{throwIfNoEntry:false})))
    throw Error('测试配置已存在。')
  for (const name of scripts) writeFileSync(join(dir,name),code(name),exclusive)
  writeFileSync(source,JSON.stringify(definition,null,2)+'\n',exclusive)
}

function read(file) {
  const s=lstatSync(file)
  if (!s.isFile() || s.nlink!==1) throw Error('无法核实测试文件。')
  return readFileSync(file,'utf8')
}

// hooks/list establishes eligibility, not enforcement. Verify the actual tool
// result, trial-events and file contents separately for every desktop turn.
export function checkTrialHook(entry,{shell=false}={}) {
  const {dir,scripts,matcher,source,command,definition,binding}=trial(entry.cwd,shell)
  const matches=entry.hooks.filter(h=>h.sourcePath===source)
  const [hook]=matches
  if (entry.errors.length || matches.length!==1 || hook.trustStatus!=='trusted' ||
      hook.enabled!==true || hook.async!==false || hook.eventName!=='preToolUse' ||
      hook.handlerType!=='command' || hook.matcher!==matcher || hook.command!==command ||
      scripts.some(name=>read(join(dir,name))!==code(name)) || !equal(JSON.parse(read(source)),definition)) {
    throw Error('测试 Hook 尚未通过信任、启用与定义检查。')
  }
  return binding
}

export function setTrialBinding(entry,threadId,enabled,{shell=false,strict=false,task}={}) {
  const binding=checkTrialHook(entry,{shell})
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(threadId) ||
      typeof enabled!=='boolean' || typeof strict!=='boolean' || typeof shell!=='boolean' ||
      (strict && !shell)) throw Error('无效的测试会话或开关。')
  if (task!==undefined) {
    if (shell || !/^task-[AB]$/.test(task)) throw Error('无效的并发实验任务。')
    return writeFileSync(join(entry.cwd,'.codex','trial-'+threadId+'.json'),
      JSON.stringify({threadId,enabled,task})+'\n',exclusive)
  }
  const body=JSON.stringify(shell?{threadId,enabled,strict}:{threadId,enabled})+'\n'
  if (!lstatSync(binding,{throwIfNoEntry:false})) return writeFileSync(binding,body,exclusive)
  const previous=JSON.parse(read(binding))
  if (previous.threadId!==threadId || typeof previous.enabled!=='boolean') throw Error('测试会话不一致。')
  const temp=binding+'.'+randomUUID()
  writeFileSync(temp,body,exclusive)
  try { renameSync(temp,binding) } catch (error) {
    unlinkSync(temp)
    throw error
  }
}
