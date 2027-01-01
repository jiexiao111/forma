import {checkDocumentedControls} from './check-doc-controls.mjs'
import {limits} from './doc-facts.mjs'

// Read only the supplied snapshot, including for --staged. Never execute its source.
const guide='docs/guide/'
const review=guide+'协作改稿/'
const batch=review+'批量审阅.md'
const modes=guide+'编辑与排版/切换模式与快捷键.md'
const materials=guide+'编辑与排版/引用素材.md'
const editor='docs/product/文档创作/编辑与阅读.md'
const comments=review+'发送选文评论.md'
const proposal='docs/product/AI 协作/协作改稿/提出修改.md'
const ui='web/index.html'

// parsePage already removes code, comments and link targets. Historical notes
// and future plans neither establish nor contradict current product behavior.
export function currentGuidance(pages) {
  const docs=new Map()
  for (const [file,page] of pages) {
    if (!/^(?:(?:README|PRODUCT|DESIGN|ARCHITECTURE)\.md$|docs\/(?:guide|product|design|design-spec|architecture|engineering)\/)/.test(file)) continue
    if (/^\*\*历史验收记录 · Forma /m.test(page.prose)) continue
    let skip=0
    const text=page.prose.split('\n').filter(line=>{
      const depth=line.match(/^#+(?= )/)?.[0].length
      if (depth && (!skip || depth<=skip))
        skip=/^#+\s+(?:历史|早期实验|后续|未来|计划|暂缓|示例)/.test(line) ? depth : 0
      return !skip
    }).join('\n')
    docs.set(file,text)
  }
  return docs
}

export function checkImplementation(pages,read,report,warnings) {
  let count=0
  const prose=file=>pages.get(file)?.prose ?? ''
  const html=read(ui).replace(/<!--[\s\S]*?-->/g,''),buttons=new Map()
  for (const [,attrs,body] of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
    const attr=name=>attrs.match(new RegExp('\\s'+name+'=["\']([^"\']+)["\']'))?.[1]
    const label=body.replace(/<span\b[^>]*class="review-count"[^>]*>.*?<\/span>/g,'')
      .replace(/<[^>]+>/g,'').trim().replace(/^×$/,'') || attr('aria-label')
    if (attr('id')) buttons.set(attr('id'),label)
    if (attr('data-mode')) buttons.set('mode:'+attr('data-mode'),label)
  }
  count+=checkDocumentedControls(pages,read,report,html,buttons)
  function expect(file,label,source) {
    count++
    if (!label) return report(ui,'找不到控件或名称 '+source+'，请核对 '+file)
    const term='「'+label+'」'
    if (!prose(file).includes(term)) report(file,'缺少 '+term+'，请核对 '+ui+' '+source)
  }
  for (const [file,ids] of [
    [batch,['taskPending','trToggleAll','trAccept','trReject']],
    [review+'逐条审阅.md',['pending','previous','nextButton','accept','reject','acceptAll','rejectAll']],
    [review+'处理冲突.md',['keepLatest','retryOne','retryAll']],
    [modes,['reload','overwrite']],
    [editor,['mode:edit','mode:source','mode:read']],
    [comments,['addComment','commentsToggle','draftDone','draftDelete','draftCollapse','commentsClose','commentMain','commentSide',
      'commentCheck','commentRestore','commentLatest','commentMerge','commentRetry']],
  ]) for (const id of ids) expect(file,buttons.get(id),id)
  // Extract both lists independently. Looking only at the surviving buttons
  // silently loses a check when one is removed.
  const toolbar=html.match(/<div\b[^>]*\sid=["']selectionTools["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? ''
  const formatting=new Set()
  count++
  if (!/<button\b(?=[^>]*\sid=["']addComment["'])(?=[^>]*\sdata-comment(?:\s|=|>))[^>]*>/.test(toolbar))
    report(ui,'选区工具栏缺少评论入口或 data-comment 标记')
  for (const [tag] of toolbar.matchAll(/<button\b[^>]*>/gi)) {
    // Comments share the floating toolbar but never wrap or edit Markdown.
    if (/\sdata-comment\b/.test(tag) && !/\sdata-wrap=/.test(tag)) continue
    const name=tag.match(/\saria-label=["']([^"']+)["']/)?.[1]?.trim()
    if (!name || !/\sdata-wrap=["'][^"']+["']/.test(tag)) {
      report(ui,'选区排版按钮缺少名称或 data-wrap'+(name?' → '+name:''))
      continue
    }
    if (formatting.has(name)) report(ui,'选区排版按钮重名 → '+name)
    formatting.add(name)
  }
  const list=prose(editor).match(/(?:浮动|选区)工具栏设置([^。；\n]+)/)?.[1] ?? ''
  const documented=new Set(list.split(/[、，或和及]/).map(s=>s.trim().replace(/^「|」$/g,'')).filter(Boolean))
  if (!formatting.size) report(ui,'无法提取选区排版操作')
  if (!documented.size) report(editor,'无法提取选区排版清单，请核对「浮动工具栏设置…」')
  for (const name of formatting) {
    count++
    if (!documented.has(name)) report(editor,'选区排版清单缺少「'+name+'」，请核对 '+ui)
  }
  for (const name of documented) {
    count++
    if (!formatting.has(name)) report(editor,'仍列出「'+name+'」，但 '+ui+' 的选区工具栏没有该按钮')
  }

  const sizes=limits(read)
  for (const [file,key,rule] of [
    [guide+'开始写作/打开文档.md','MAX_BYTES',/Markdown 文件[^\n。]*?(\d+)\s*(KB|MB)/i],
    [materials,'uploadLimit',/单个文件[^\n。]*?(\d+)\s*(KB|MB)/i],
    [materials,'imageLimit',/(\d+)\s*(KB|MB)\s*的\s*PNG/i],
    [materials,'textLimit',/(\d+)\s*(KB|MB)\s*的常用文本/i],
  ]) {
    count++
    const doc=prose(file).match(rule)
    const size=sizes[key]
    if (!size) report(file,'无法读取服务端限制 '+key+'，请复核提取规则')
    else if (!doc || Number(doc[1])*(doc[2].toUpperCase()==='MB'?1048576:1024)!==size)
      report(file,'请核对 '+key+'，服务端为 '+(size%1048576?size/1024+' KB':size/1048576+' MB')+'，文档为 '+(doc?doc[1]+' '+doc[2]:'未找到'))
  }

  // These outcomes are exercised by the service and workbench tests. Keep
  // the important distinctions visible even if the controls are unchanged.
  function requireRule(file,pattern,description) {
    count++
    if (!pattern.test(prose(file))) report(file,'缺少关键行为说明，请核对「'+description+'」')
  }
  requireRule(batch,/所有文件/,'主窗口审阅入口')
  requireRule(comments,/不会自动重发/,'结果不明时保留评论且不自动重发')
  requireRule(comments,/不会撤回[^。\n]*重复/,'恢复草稿不会撤回，重发可能重复')
  requireRule(comments,/侧聊[^。\n]*讨论[^。\n]*转交主聊/,'侧聊讨论后由用户转交主聊')
  requireRule(proposal,/相对路径[^。\n]*版本[^。\n]*选文/,'同名文档的来源和定位')
  requireRule('docs/design-spec/写作与阅读/表格.md',/单元格[^。\n]*评论/,'表格单元格选文评论')
  requireRule(review+'处理冲突.md',/失败[^不未。！\n]{0,12}保留原建议/,'重新生成失败保留原建议')
  for (const file of [batch,'docs/product/AI 协作/协作改稿/批量审阅.md',
    'docs/design/审阅改稿/批量审阅.md','docs/design-spec/审阅改稿/批量审阅.md']) {
    requireRule(file,/接受[^不未。！\n]{0,12}跳过冲突/,'批量接受跳过冲突')
    requireRule(file,/拒绝[^不未。！\n]{0,15}(?:清除|删除|移除|包含)[^。！\n]{0,12}冲突/,'批量拒绝包含所选冲突')
  }

  // Heuristics flag contradictions for human review, not proof of a feature.
  function audit(file,text) {
    if (/^# .+\n\s*(后续计划|未来计划)/.test(text)) return
    let plannedDepth=0
    for (const [i,line] of text.split('\n').entries()) {
      const depth=line.match(/^#+(?= )/)?.[0].length
      if (depth && (!plannedDepth || depth<=plannedDepth))
        plannedDepth=/后续|计划|未来|暂缓|历史/.test(line)?depth:0
      if (plannedDepth) continue
      if (/(?:选区|浮动)工具栏只(?:用于|能|可|支持|调整|做)?排版|侧聊自动(?:回稿|送审)/.test(line))
        report(file+':'+(i+1),'请核对选文评论入口和侧聊回稿方式')
      for (const sentence of line.split(/[。！？]/)) {
        if (/尚未|计划|暂不|不能|不支持|没有|无法|未实现/.test(sentence)) continue
        const reason=/导出.{0,24}HTML|HTML.{0,16}导出|保存[和、与]导出/i.test(sentence)?'文档导出是否已实现':
          /(?:浮动|选区)工具栏.{0,30}(?:润色|缩写|扩写|翻译|改稿|输入要求|请 Agent)/.test(sentence)?'选区工具栏是否提供 AI 改稿':
          /(?:批量|全部)拒绝」?[^不]{0,8}跳过冲突/.test(sentence)?'拒绝操作是否包含冲突':''
        if (reason) warnings.push(file+':'+(i+1)+' 请对照当前实现复核'+reason)
      }
    }
  }
  for (const [file,page] of pages) {
    if (/^(README|PRODUCT|DESIGN|ARCHITECTURE)\.md$|^docs\/(guide|product|design|design-spec|architecture)\//.test(file))
      audit(file,page.prose)
  }
  const diagram='docs/architecture/forma-architecture.html'
  audit(diagram,read(diagram).split('\n').map(line=>line.includes('<li>')?line.replace(/<[^>]*>/g,''):'').join('\n'))
  return count
}
