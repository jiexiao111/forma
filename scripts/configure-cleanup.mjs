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

export function configure(text) {
  const block="[cleanup]\nscript = '''\n"+script+"'''"
  if (text.trimEnd().endsWith(block)) return text
  if (!/^\[setup\]\s*$/m.test(text) || /^\s*(?:\[\s*cleanup\b|cleanup\s*=)/m.test(text)) {
    throw Error('环境配置不兼容或已有清理脚本，请先核对。')
  }
  return text.trimEnd()+'\n\n'+block+'\n'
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
