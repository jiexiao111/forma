import {realpathSync,readFileSync} from 'node:fs'
import {deliver} from './delivery/flow.mjs'

const [action,slug,...options]=process.argv.slice(2)

async function execute(command,wait,input) {
  const controller=new AbortController()
  const cancel=()=>controller.abort()
  function stopWaiting() {
    process.off('SIGINT',cancel)
    process.off('SIGTERM',cancel)
  }
  if (wait) {
    process.once('SIGINT',cancel)
    process.once('SIGTERM',cancel)
    console.error(command==='sync'?'等待 PR 实际合并后同步本地 main，按 Ctrl+C 停止等待。':
      '等待本批全部接受后执行交付。待审期间可按 Ctrl+C 取消等待。')
  }
  try {
    return await deliver(realpathSync('.'),{action:command,slug,input,wait,signal:controller.signal},{stopWaiting})
  } finally { stopWaiting() }
}

if (action==='--help') {
  console.log('node scripts/deliver.mjs prepare <功能名> < 清单.json\nnode scripts/deliver.mjs check <功能名>\nnode scripts/deliver.mjs run <功能名> [--wait] [--watch-merge]\nnode scripts/deliver.mjs sync <功能名> [--wait]\n清单字段为 title、documents、files。未提交的同一功能每轮送审后、接受前沿用原功能名 prepare，列出当轮待审文档和完整实现文件。保留原需求并追加更正。新一轮整批接受后直接 run，无需另行确认登记。可用 after 指定前置交付。补登记还需 recovery 中的原批次 group、spec、documents 和全部接受回执。仅 run 推送并创建 PR。sync 只核对合并并同步本地 main。')
} else {
  const wait=options.includes('--wait'),watch=options.includes('--watch-merge')
  const invalid=options.length!==Number(wait)+Number(watch) || watch && action!=='run' ||
    wait && !['run','sync'].includes(action)
  let input
  if (!invalid && action==='prepare') {
    try { input=JSON.parse(readFileSync(0,'utf8')) } catch { /* reject invalid input below */ }
  }
  let result=invalid || action==='prepare' && !input ?
    {status:'needs-ai',stage:'命令参数',reason:'请用 --help 查看用法和清单字段。'} :
    await execute(action,wait,input)
  if (watch && result.status==='awaiting-approval') {
    console.error('请复核并决定是否合并 '+result.url+'  '+result.commit)
    result=await execute('sync',true)
  }
  console.log(JSON.stringify(result,null,2))
  process.exitCode=result.status==='needs-ai' ? 1 : result.status==='pending' ? 2 : 0
}
