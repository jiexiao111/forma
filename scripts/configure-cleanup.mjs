// Install into the selected local environment, without replacing setup or actions.
import {execFileSync} from 'node:child_process'
import {readFileSync,realpathSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {atomicWrite} from '../service/library.mjs'

export const script=`set -e
cd "\${CODEX_WORKTREE_PATH:-$PWD}"
runner="\${CODEX_SOURCE_TREE_PATH:-$PWD}/scripts/live-test.mjs"
if [ ! -f "$runner" ]; then runner="$PWD/scripts/live-test.mjs"; fi
if [ ! -f "$runner" ]; then echo "当前版本未安装 Forma 测试清理脚本" >&2; exit 0; fi
if [ -x /Applications/ChatGPT.app/Contents/Resources/node ]; then
  exec /Applications/ChatGPT.app/Contents/Resources/node "$runner" --cleanup
fi
exec node "$runner" --cleanup`

const incompatible=()=>Error('环境配置不兼容或已有自定义清理脚本，请先核对。')

// Codex writes one assignment per line, except multiline shell strings.
// Skip the whole string so a command containing "[cleanup]" cannot be edited.
function* entries(text) {
  const line=/[^\n]*(?:\n|$)/y
  const multiline=/[ \t]*(?:[\w-]+|"[\w-]+"|'[\w-]+')[ \t]*=[ \t]*('''|""")/y
  for (let start=0;start<text.length;) {
    multiline.lastIndex=start
    const quote=multiline.exec(text)?.[1]
    line.lastIndex=start
    if (quote) {
      const end=quote==="'''" ? /'{3,5}/g : /\\[\s\S]|"{3,5}/g
      end.lastIndex=multiline.lastIndex
      let match
      do { match=end.exec(text) } while (match?.[0].startsWith('\\'))
      if (!match) throw incompatible()
      line.lastIndex=end.lastIndex
    }
    line.exec(text)
    yield {start,end:line.lastIndex,body:text.slice(start,line.lastIndex).trim()}
    start=line.lastIndex
  }
}

export function configure(text) {
  const nl=text.includes('\r\n') ? '\r\n' : '\n'
  const value="'''"+nl+script.replaceAll('\n',nl)+"'''"
  let setup=false, inCleanup=false, insert, replacement
  for (const {body,start,end} of entries(text)) {
    if (!body || body.startsWith('#')) continue
    if (body.startsWith('[')) {
      const header=body.split('#',1)[0].trim()
      if (/^\[\s*setup\s*\]$/.test(header)) setup=true
      inCleanup=/^\[\s*(?:cleanup|"cleanup"|'cleanup')\s*\]$/.test(header)
      if (inCleanup) {
        if (insert!==undefined) throw incompatible()
        insert=end
      } else if (/^\[+\s*['"]?cleanup\b/.test(header)) throw incompatible()
      continue
    }
    if (/^(?:cleanup|"cleanup"|'cleanup')\s*[.=]/.test(body)) throw incompatible()
    if (!inCleanup) continue
    const key=/^[ \t]*(?:script|"script"|'script')[ \t]*=[ \t]*/.exec(text.slice(start,end))
    if (!key || replacement) throw incompatible()
    const from=start+key[0].length
    const raw=text.slice(from,end).trimEnd()
    // TOML basic strings decode escapes. In literal strings '\n' is a command.
    const empty=/^(?:('''|')\s*\1|("""|")(?:\s|\\[tnrf])*\2)(?=[ \t]*(?:#[^\n]*)?$)/.exec(raw)
    const standard=raw.startsWith(value) && /^[ \t]*(?:#[^\n]*)?$/.test(raw.slice(value.length))
    if (!empty && !standard) throw incompatible()
    replacement={from,to:from+(empty?.[0].length ?? value.length)}
  }
  if (!setup) throw incompatible()
  if (replacement) return text.slice(0,replacement.from)+value+text.slice(replacement.to)
  const assignment='script = '+value+nl
  if (insert!==undefined) {
    return text.slice(0,insert)+(text[insert-1]==='\n'?'':nl)+assignment+text.slice(insert)
  }
  return text+(text.endsWith('\n')?'':nl)+nl+'[cleanup]'+nl+assignment
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
  const source=git('worktree','list','--porcelain','-z').split('\0')[0].slice('worktree '.length)
  const relative=join('.codex','environments','environment.toml')
  const file=join(source,relative)
  const dir=git('rev-parse','--absolute-git-dir')
  const linked=dir!==git('rev-parse','--path-format=absolute','--git-common-dir')
  const config=join(dir,'config.worktree')
  const key='codex.localEnvironmentConfigPath'
  const files=[file]
  let selected
  if (linked) {
    try { selected=git('config','--file',config,'--get',key) }
    catch (error) { if (error.status!==1) throw error }
    // Codex may copy the selected environment into the new checkout.
    const local=join(git('rev-parse','--show-toplevel'),relative)
    if (selected===local) files.push(local)
    else if (![undefined,'__none__',file].includes(selected)) throw Error('当前工作树关联了其他环境。')
  }
  const writes=files.map(path=>{
    if (realpathSync.native(path)!==path || !lstatSync(path).isFile()) throw Error('环境文件路径异常。')
    const old=readFileSync(path,'utf8'), updated=configure(old)
    return ()=> {
      if (updated!==old) atomicWrite(path,updated,lstatSync(path).mode & 0o777,()=>{
        if (readFileSync(path,'utf8')!==old) throw Error('环境设置已变化。')
      })
    }
  })
  for (const write of writes) write()
  if (linked && files.length===1 && selected!==file) git('config','--file',config,key,file)
  console.log('环境清理脚本已配置',...files)
}
