// Installed as service/profile.mjs ONLY in Forma Test.app. No live Codex client.
import {basename,join} from 'node:path'
import {existsSync,realpathSync,renameSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {Library,Failure} from '../service/library.mjs'

export const home=process.env.FORMA_HOME
export const defaultPort=0
export const enableAgent=false
if (!home || !/^forma-test-[0-9a-f-]{36}$/i.test(basename(home)) || process.env.HOME!==home ||
    !process.permission || process.permission.has('child') || process.permission.has('fs.write','/') ||
    realpathSync(home)!==home || !existsSync(join(home,'.menu.lock'))) {
  throw new Error('Forma Test 需要独立的临时目录与文件访问限制。')
}

export function options() {
  if (!existsSync(join(home,'library.json'))) {
    const library=new Library(home)
    const file=library.createDraftFile('测试文档.md')
    writeFileSync(file,'# Forma Test\n\n这是临时文档。退出测试版后，文档和设置会一起清空。\n')
    library.open({path:file})
  }
  const offline=async()=>{ throw new Failure('Forma Test 仅支持本地测试，未连接真实 Codex。') }
  return {
    bridge:{projects:async()=>[],create:offline,checkOrdinary:offline,verify:offline,close:async()=>{}},
    trash:({file})=>renameSync(file,join(home,'removed-'+randomUUID()))
  }
}
