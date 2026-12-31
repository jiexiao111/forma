import {limits} from './doc-facts.mjs'

const guide='docs/guide/协作改稿/指定改稿范围.md'
const proposal='docs/product/AI 协作/协作改稿/提出修改.md'
const delivery='docs/engineering/文档与存储/多层目录送审.md'
const assets='docs/product/素材管理/使用参考资料.md'
const storage='docs/engineering/素材与引用/README.md'
const outdated=[
  /AI 仅提供建议，修改需你确认|只读会话不能修改素材/g,
  /要改另一篇，先在工作台切到|只读改稿仍以当前篇为限|正式版仍只对当前篇改稿/g,
  /创建目录和批量送审仅供[^。\n]*普通会话|只读会话[^。\n]{0,10}(?:只能修改当前|不能批量送审)/g,
  /只读会话(?:可|可以|能)直接改写正文|正文(?:无需审阅直接写入|自动接受)/g,
]

// parsePage already blanks out code, comments and link targets. Keep historical
// instructions out of both the required facts and the search for old claims.
function current(prose) {
  let skip=0
  return prose.split('\n').filter(line=>{
    const depth=line.match(/^#+(?= )/)?.[0].length
    if (depth && (!skip || depth<=skip))
      skip=/^#+\s+(?:历史|早期实验|后续|未来|计划|暂缓|示例)/.test(line) ? depth : 0
    return !skip
  }).join('\n')
}

export function checkReadonlyDelivery(pages,read,report) {
  let count=0
  const docs=new Map()
  const source=file=>read(file).replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/.*$/gm,'')
  function check(file,ok,message) {
    count++
    if (!ok) report(file,'只读收稿 · '+message)
  }
  for (const [file,page] of pages) {
    if (!/^(?:(?:README|PRODUCT|DESIGN|ARCHITECTURE)\.md$|docs\/(?:guide|product|design|design-spec|architecture|engineering)\/)/.test(file)) continue
    if (/^\*\*历史验收记录 · Forma /m.test(page.prose)) continue
    const text=current(page.prose)
    docs.set(file,text)
    for (const rule of outdated) for (const old of new Set(text.match(rule)))
      report(file,'只读收稿 · 请修正过时或越权描述「'+old+'」')
  }
  const doc=file=>docs.get(file) ?? ''

  // Compare the actual permission hints, not a second copy of the UI text.
  const hint=source('web/index.html').match(/<button\b[^>]*data-kind="readonly"[^>]*>(?:(?!<\/button>)[\s\S])*?<small>([^<]+)<\/small>/)?.[1]
  check('web/index.html',hint,'缺少只读选项说明')
  for (const [file,pattern] of [
    ['web/app.js',/kind\s*===\s*'readonly'\s*&&\s*s\.currentId\s*\?\s*'([^']+)'/],
    ['mac/Service.swift',/let hint\s*=\s*self\s*==\s*\.readonly\s*\?\s*"([^"]+)"/],
  ]) check(file,hint && source(file).match(pattern)?.[1]===hint,'权限提示与新建会话选项不一致')
  for (const file of ['docs/product/AI 协作/会话管理/权限选择.md','docs/design/会话管理/页面与权限.md',
    'docs/design-spec/会话管理/页面与权限.md'])
    check(file,hint && doc(file).includes(hint),'请同步只读权限提示')

  // Detect a removed entry point even if the corresponding prose still exists.
  for (const [file,pattern,what] of [
    ['service/cli.mjs',/if\s*\(action\s*===\s*'prepare'\s*&&/,'prepare 入口'],
    ['service/material-reader.mjs',/=\s*prepareReview\(/,'本地准备'],
    ['service/workbench.mjs',/=>\s*collectReadonly\(/,'工作台收稿'],
    ['service/readonly-delivery.mjs',/base\.receipt\s*!==\s*batch\.receipt/,'回执校验'],
    ['service/agent-documents.mjs',/delivery\?\.commitMaterials\(\)/,'混合批次保存素材'],
  ]) check(file,pattern.test(source(file)),'未找到'+what+'，请核对 '+delivery)

  const ui=source('web/materials.js')
  const refresh=ui.match(/class="mat-refresh"[^>]*aria-label="([^"]+)"/)?.[1]
  const notice=ui.match(/status\.textContent\s*=\s*'([^']*素材有更新[^']*)'/)?.[1]
  check('web/materials.js',refresh && notice?.includes('「'+refresh+'」'),'素材更新提示与刷新按钮不一致')
  check(storage,notice && doc(storage).includes(notice),'缺少素材更新提示')
  for (const file of ['docs/guide/编辑与排版/引用素材.md','docs/design/组织文档/任务与素材.md',
    'docs/design-spec/组织文档/任务与素材.md'])
    check(file,refresh && doc(file).includes(refresh),'需说明预览期间如何刷新素材')

  const size=limits(read).textLimit
  const formats=source('service/materials.mjs').match(/^export const agentText=.*\(\?:([\w|]+)\)\$\/i\.test\(name\)/m)?.[1]
  const types=formats?.split('|').sort().join('|')
  for (const file of [assets,storage]) {
    const limit=doc(file).match(/每份最多\s*(\d+)\s*KB/i)
    check(file,size && Number(limit?.[1])*1024===size,'请核对单份文本素材上限 textLimit')
    const line=doc(file).split('\n').find(s=>s.includes('每份最多')) ?? ''
    const listed=[...line.matchAll(/\.([a-z]+)\b/gi)].map(m=>m[1]).sort().join('|')
    check(file,types && types===listed,'请核对可保存的文本素材格式与 service/materials.mjs 的 agentText')
  }
  for (const [file,pattern,what] of [
    [guide,/只读会话[^。\n]*多篇/,'只读跨篇改稿'],
    [guide,/接受后才(?:会)?写入正文/,'正文须接受后写入'],
    [proposal,/只读会话[^\n]*未打开的文档[^。\n]*多篇/,'未打开文档也可批量送审'],
    [delivery,/只读会话自动收稿/,'只读会话自动收稿'],
    [delivery,/来源版本[^。\n]*重新读取/,'版本变化后重新读取'],
    [delivery,/拒绝[^。\n]*不会撤销[^。\n]*目录[^。\n]*空稿[^。\n]*素材/,'拒绝正文不撤销建目录、空稿和素材'],
    [assets,/文本素材[^。\n]*直接保存[^。\n]*无需审阅/,'文本素材直接保存'],
    [assets,/登记为文档[^。\n]*仍须[^。\n]*送审/,'已登记的素材仍须送审'],
  ]) check(file,pattern.test(doc(file)),'缺少说明「'+what+'」')
  return count
}
