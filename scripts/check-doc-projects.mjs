const sessions='docs/product/AI 协作/会话管理/'
const guide='docs/guide/开始写作/打开文档.md'
const matching='docs/engineering/Codex 协作/工作目录核验.md'
const choicePage='docs/engineering/Codex 协作/会话选择与标签复用.md'
const matcher='service/project-choice.mjs'

export function checkProjectChoice(docs,read,report) {
  let count=0
  function check(file,ok,message) {
    count++
    if (!ok) report(file,'工程选择 · '+message)
  }
  for (const [file,text] of docs) {
    if (/只有默认工程在其中时才优先选它|多个工程共用[^。\n]*一律选择默认工程|取消选择工程[，后 ]*(?:自动(?:使用默认工程|撤销归档)|不保留归档状态)/.test(text))
      report(file,'工程选择 · 请修正过时的默认工程或取消规则')
  }
  for (const [file,pattern,what] of [
    [sessions+'首次关联.md',/向上[^。\n]*最近的匹配目录/,'最近匹配优先'],
    [sessions+'首次关联.md',/先(?:保留|选)[^。\n]*主目录[^。\n]*工程。[^。\n]*才考虑[^。\n]*附加目录/,'同层主目录优先于附加目录'],
    [sessions+'首次关联.md',/默认工程在候选中才优先/,'默认工程仅在剩余候选中优先'],
    [sessions+'首次关联.md',/(?:没有|无)匹配时不指定工程/,'无匹配不指定工程'],
    [sessions+'切换与解绑.md',/工作台会话菜单[^。\n]*手动新建[^。\n]*优先[^。\n]*当前工程/,'工作台手动新建优先当前工程'],
    [sessions+'切换与解绑.md',/「所有文件」新建[^。\n]*目录匹配/,'所有文件按目录新建'],
    [sessions+'会话关联.md',/仅本次有效[^。\n]*不(?:修改|改变)默认工程[^。\n]*不改变所选权限/,'临时选择保留默认设置和权限'],
    [sessions+'默认模式.md',/选择工程[^。\n]*取消[^。\n]*不(?:会)?新建/,'选择工程可中止自动新建'],
    [guide,/「取消」[^。\n]*不(?:会)?新建会话/,'取消不新建会话'],
    ['docs/guide/管理任务与文件/切换任务与文档.md',/取消选择[^。\n]*保留原关联[^。\n]*不[^。\n]*新建空稿/,'取消改绑保留关联和目录'],
    [sessions+'归档与恢复.md',/取消选择工程[^。\n]*(?<!不)保留归档状态[^。\n]*不新建会话/,'取消选择工程保留已完成的归档'],
    [matching,/内层附加目录优先于外层主目录/,'嵌套目录的回归依据'],
    [choicePage,/取消后保留评论/,'取消后保留评论的回归依据'],
  ]) check(file,pattern.test(docs.get(file) ?? ''),'缺少说明「'+what+'」')

  // Check the wiring in the supplied snapshot. Exercise ordering, retries and
  // cancellation effects in service tests rather than executing snapshot code.
  const source=file=>read(file).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm,'')
  const choice=source(matcher),workbench=source('service/workbench.mjs')
  const picker=source('mac/Forma.swift').match(/class ProjectPicker\b[\s\S]*?\n}/)?.[0] ?? ''
  check('mac/Forma.swift',/let title\s*=\s*"[^"\n]*选择工程（仅本次）"/.test(picker)
    && /menu\.addItem\(withTitle:\s*title\b/.test(picker),'请核对原生菜单的临时选择提示和 '+guide)
  for (const [file,code,pattern,what] of [
    [matcher,choice,/\.filter\(\s*row\s*=>\s*row\.primary\s*\)/,'主目录筛选'],
    [matcher,choice,/matches\.find\(\s*row\s*=>\s*row\.project\.id\s*===\s*app\.library\.defaultProject\?\.id/,'候选内的默认工程'],
    [matcher,choice,/if\s*\(!selected\)\s*throw new ProjectCancelled\(/,'取消选择处理'],
    ['service/workbench.mjs',workbench,/return matchProject\(this,\s*folder,\s*docId\)/,'工作台匹配入口'],
    ['service/workbench.mjs',workbench,/await this\.currentProject\(doc\)\s+if\s*\(project\)\s*return project/,'手动新建的当前工程优先规则'],
    ['service/workbench.mjs',workbench,/await this\.bridge\.setArchived\(threadId,archived,binding\)\s+setSessionArchived\(this\.bridge,v,binding,archived\)\s+return\b/,'归档后直接返回，保留当前会话'],
    ['service/recent-folders.mjs',source('service/recent-folders.mjs'),/await app\.projectForFolder\(folder\)/,'任务改绑的工程匹配入口'],
    ['service/main.mjs',source('service/main.mjs'),/action\s*===\s*'projectResult'\)\s*\{\s*choices\.finish\(cmd\)/,'选择结果接收入口'],
  ]) check(file,pattern.test(code),'未找到'+what+'，请核对工程匹配与临时选择规则')
  return count
}
