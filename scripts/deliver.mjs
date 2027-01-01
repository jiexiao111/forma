import {realpathSync,readFileSync} from 'node:fs'
import {deliver} from './delivery/flow.mjs'

const [action,slug,option,...extra]=process.argv.slice(2)
if (action==='--help') {
  console.log('node scripts/deliver.mjs prepare <功能名> < 清单.json\nnode scripts/deliver.mjs check <功能名>\nnode scripts/deliver.mjs run <功能名> [--wait]\n清单字段为 title、documents、files。仅 run 推送并创建 PR。')
} else {
  let input
  if (action==='prepare') {
    try { input=JSON.parse(readFileSync(0,'utf8')) } catch { /* reject invalid input below */ }
  }
  const invalid=extra.length || option!==undefined && option!=='--wait' || action==='prepare' && !input
  const wait=option==='--wait',controller=new AbortController()
  const cancel=()=>controller.abort()
  function stopWaiting() {
    process.off('SIGINT',cancel)
    process.off('SIGTERM',cancel)
  }
  if (wait) {
    process.once('SIGINT',cancel)
    process.once('SIGTERM',cancel)
    console.error('等待本批全部接受后执行交付。待审期间可按 Ctrl+C 取消等待。')
  }
  const result=invalid ? {status:'needs-ai',stage:'命令参数',reason:'请用 --help 查看用法和清单字段。'} :
    await deliver(realpathSync('.'),{action,slug,input,wait,signal:controller.signal},{stopWaiting})
  stopWaiting()
  console.log(JSON.stringify(result,null,2))
  process.exitCode=result.status==='needs-ai' ? 1 : result.status==='pending' ? 2 : 0
}
