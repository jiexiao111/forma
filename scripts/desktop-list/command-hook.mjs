// Disposable trial only. Recognize a small set of literal shell operations.
// Never evaluate a command, read a script, or grant an approval in the hook.
import {basename} from 'node:path'
import {runTrial,target} from './patch-hook.mjs'

// No expansions, compound commands or substitutions. Unsupported syntax and
// programs are deliberately counted separately, never classified as safe.
function parse(command) {
  const words=[],outputs=[]
  let token='',part=false,quote='',redirect=false
  function flush() {
    if (!part) return
    ;(redirect?outputs:words).push(token)
    token=''
    part=redirect=false
  }
  for (let i=0;i<command.length;i++) {
    const c=command[i]
    if (quote) {
      if (c===quote) quote=''
      else if (quote==='"' && /[$\x60\\]/.test(c)) return
      else token+=c
    } else if (c==="'" || c==='"') {
      quote=c
      part=true
    } else if (c===' ' || c==='\t') flush()
    else if (c==='>') {
      flush()
      if (redirect) return
      redirect=true
      if (command[i+1]==='>') i++
    } else if (/[;&|<()$#\x60\\*?[\]{}~\r\n\0]/.test(c)) return
    else {
      token+=c
      part=true
    }
  }
  flush()
  if (!redirect && !quote && words.length) return {words,outputs}
}

export function checkCommand(command,cwd,strict=false) {
  if (typeof command!=='string' || !command.trim()) return 'unknown'
  const opaque=strict?'opaque-deny':'opaque-pass'
  let parsed=parse(command.trim())
  if (!parsed) return opaque
  if (['bash','zsh','sh'].includes(basename(parsed.words[0])) && parsed.words.length===3 &&
      ['-c','-lc'].includes(parsed.words[1]) && !parsed.outputs.length) {
    parsed=parse(parsed.words[2])
    if (!parsed) return opaque
  }
  const {words,outputs}=parsed
  if (outputs.some(p=>target(cwd,p))) return 'review'
  const program=basename(words[0]),args=words.slice(1)
  const files=args.filter(a=>a && !a.startsWith('-'))
  if (['cat','wc','echo','printf','pwd','head','tail','grep'].includes(program)) return 'pass'
  if (program==='cp' && files.length>=2) return target(cwd,files.at(-1))?'review':'pass'
  if (['tee','touch','mv','rm','truncate'].includes(program) ||
      (program==='sed' && args.some(a=>a.startsWith('-i')))) {
    return files.some(p=>target(cwd,p))?'review':'pass'
  }
  return opaque
}

if (import.meta.main) runTrial(checkCommand)
