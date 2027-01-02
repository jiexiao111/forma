// Resolve names from declarations in the checked snapshot. Keep scenarios separate:
// a label in help text, a comment or another window is not a working control.
const normalize=name=>name.trim().replace(/…$/,'')
const captures=(source,pattern)=>[...source.matchAll(pattern)].flatMap(m=>m.slice(1).filter(Boolean))

export function checkDocumentedControls(pages,read,report,html,buttons) {
  let count=0
  const source=file=>read(file).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm,'')
  const app=source('web/app.js'),task=source('web/taskreview.js')
  const files=source('mac/FilesWindow.swift'),mac=source('mac/Forma.swift')
  const assets=source('web/materials.js'),workspace=source('web/workspace.js')
  const ids=(...keys)=>keys.map(key=>buttons.get(key))
  const modes=ids('mode:edit','mode:source','mode:read')
  const comments=ids('addComment','commentsToggle','draftDone','draftDelete','draftCollapse','commentsClose','commentMain','commentSide',
    'commentCheck','commentRestore','commentLatest','commentMerge','commentRetry')
  const pending=[...ids('pending','taskPending'),...captures(html,/class="review-label">([^<]+)/g)]
  const saved=captures(app,/\['([^']+)',\s*'file'\]/g)
  const windowName=captures(mac,/add\(window,\s*"([^"]+)",\s*nil,\s*#selector\(showFiles\)/g)
  const picker=mac.match(/class ProjectPicker\b[\s\S]*?\n}/)?.[0] ?? ''
  const projectActions=captures(picker,/menu\.addItem\(withTitle:\s*"([^"]+)",\s*action:\s*#selector\(select\(/g)
  const history=captures(html,/id="history"[^>]*>\s*<h2>([^<]+)/g)
  const current=captures(html,/class="session-current"[^>]*>([^<]+)/g)
  const permissions=captures(html,/data-kind="(?:ordinary|readonly)">[\s\S]*?<span>([^<]+)<small>/g)
  const nativeModes=files.includes('for mode in SessionMode.allCases') ?
    captures(source('mac/Service.swift'),/self == \.readonly \? "([^"]+)" : "([^"]+)"/g) : []
  const protection=captures(app,/kind === '(?:readonly|unverified)' \? '([^']+)'/g)
  const materialActions=[...ids('assetsTab','writeTab'),
    ...captures(assets,/class="mat-add">.*?<\/svg>([^<]+)|button\.title\s*=\s*'([^']+)'/g)]
  const offline=captures(app,/status\s*===\s*'failed'\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)
  const menus=captures(mac,/NSMenu\(title: "([^"]+)"/g)
  const fileActions=captures(workspace,/\['(?:rename|move|removetask|removerecent|trashfolder|trashdocument)'(?:\+type)?,\s*'[^']+',\s*'([^']+)'/g)
  const reviewActions=ids('previous','nextButton','accept','reject','acceptAll','rejectAll')
  const conflict=[...ids('keepLatest','retryOne','retryAll'),
    ...captures(task,/picked\.size\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)]
  const batch=[...ids('trToggleAll','trAccept','trReject'),
    ...captures(html,/id="trAll"[^>]*>([^<]+)|<option value="(?:path|batch|spec)">([^<]+)/g),
    ...captures(task,/row\(list,'(未关联决策)'|node\('(?:summary|p)','(原话与约束（送审方提供）|没有独立复核记录|建议已变化，需重新复核)'/g),
    ...captures(task,/button\((?:actions|editor),'([^']+)'/g),
    ...captures(task,/textContent\s*=\s*open\s*\?\s*'([^']+)'/g)]
  const single=[...pending,...reviewActions,...protection]
  const conflicts=[...conflict,...captures(html,/id="localBlock"[^>]*><h3>([^<]+)/g),
    ...captures(task,/const hint=s.latestId \? '([^']+) · '/g)]
  const bulk=[...pending,...batch,...conflict,...windowName,
    ...captures(task,/node\('summary','([^']+)'\)/g),
    ...captures(app,/total == null \? '(.)' : number\.format\(total\)/g)]
  const fileSessionButtons=captures(files,/codex\.title\s*=.*?needsSessionChoice \? "([^"]+)" : creating \? "([^"]+)" : "([^"]+)"/g)
  const copyWidget=source('web/editor.js').match(/class CopyCode extends WidgetType\b[\s\S]*?\n}/)?.[0] ?? ''
  const codeActions=captures(copyWidget,/\bshow\('([^']+)',/g)
  const controls=[
    ['协作改稿/README',pending],
    ['开始写作/打开文档',[...windowName,...projectActions,...fileSessionButtons,
      ...captures(mac,/add\(menu, "([^"]+)", "[^"]+", #selector\(createDraft\)/g)]],
    ['编辑与排版/README',[...codeActions,...modes,...saved,...windowName]],
    ['协作改稿/逐条审阅',[...pending,...reviewActions]],
    ['协作改稿/发送选文评论',[...comments,...modes,...windowName]],
    ['协作改稿/指定改稿范围',[...comments,...pending]],
    ['协作改稿/批量审阅',[...pending,...batch,...windowName]],
    ['协作改稿/处理冲突',conflict],
    ['编辑与排版/切换模式与快捷键',[...modes,...saved,...comments,...windowName,...ids('reload','overwrite'),
      ...captures(app,/byId\('reload'\),\s*switched\s*\?\s*'([^']+)'/g)]],
    ['编辑与排版/引用素材',materialActions],
    ['管理任务与文件/切换任务与文档',[...ids('newFile','allTasks','pickFolder','returnFolder','linkFolder'),
      ...captures(mac,/dialog\.addButton\(withTitle: "([^"]+)"/g)]],
    ['管理任务与文件/整理与删除',[...windowName,...ids('allTasks'),...fileActions,...menus,
      ...captures(files,/add\(row\.folder \? "([^"]+)" : "([^"]+)"|restore\.setAccessibilityLabel\("([^"]+)"\)/g)]],
    ['管理任务与文件/浏览所有文件',[...windowName,...modes,...pending,...nativeModes,...ids('closeFileViewer','backFile'),
      ...fileSessionButtons,
      ...captures(files,/let (?:folder|document) = NSButton\(title: "([^"]+)"/g),
      ...captures(files,/let create = menu\.addItem\(withTitle: "([^"]+)"/g),
      ...captures(source('web/zoom.js'),/id="fitImage"[^>]*>([^<]+)/g),
      ...captures(mac,/add\(menu, "([^"]+)" \+ appName, "power"/g).map(prefix=>prefix+'Forma')]],
    ['管理会话/会话权限',[...permissions,...menus,...protection,...ids('newThreadBack'),
      ...captures(mac,/sectionHeader\(title: "([^"]+)"/g)]],
    ['管理会话/绑定已有会话',[...current,...offline,...ids('bindThread'),
      ...captures(source('web/bind.js'),/confirm\.textContent\s*=\s*boundTo\s*\?\s*'([^']+)'/g)]],
    ['管理会话/切换与归档',[...current,...history,...offline,...ids('confirmUnbind'),
      ...captures(html,/class="unbind-thread"[^>]*>.*?<\/svg>([^<]+)/g),
      ...captures(app,/let label = archived \? '([^']+)' : '([^']+)'/g)]],
    ['管理会话/更新与恢复',[...history,...offline,...ids('refreshApp','reconnect','connection','newThread'),
      ...captures(html,/id="updateAvailable"[^>]*>\s*<span>([^<]+)/g),
      ...captures(app,/pageExpired \? '([^']+)'|status==='unselected' \? '([^']+)'/g)]],
    ['开始写作/设置草稿箱',[...menus,...saved,...ids('newFile'),
      ...captures(mac,/add\(projectMenu, "([^"]+)", nil, select|add\(menu, "([^"]+)", "folder", #selector\(showDrafts\)/g)]],
    ['开始写作/README',captures(mac,/add\(menu, "([^"]+)", "doc", #selector\(openFile\)/g)],
    ['编辑与排版/编辑表格',[...modes,...captures(source('web/tablemenu.js'),/^\s*\['([^']+)',\s*'(?:row|column|left|center|right)'/gm)]],
  ]
  const related=[
    ['product/文档创作/编辑与阅读',[...modes,...comments,...windowName,...materialActions]],
    ['product/AI 协作/协作改稿/提出修改',[...comments,...windowName,...saved]],
    ['product/组织作品/移除与删除',[...fileActions,...menus,...ids('pickFolder','allTasks')]],
    ['product/组织作品/文件管理',[...windowName,...captures(files,/add\("([^"]+)", "/g)]],
    ['product/AI 协作/协作改稿/审阅建议',single],
    ['product/AI 协作/协作改稿/批量审阅',bulk],
    ['product/AI 协作/协作改稿/修改冲突',conflicts],
    ['design/写作与阅读/编辑模式',[...codeActions,...modes,...comments]],
    ['design-spec/写作与阅读/编辑模式',[...codeActions,...modes,...comments,...saved,
      ...captures(source('web/editor.js'),/:\s*'(开始写作…)'/g)]],
    ['design/组织文档/任务与素材',materialActions],
    ['design-spec/组织文档/任务与素材',[...materialActions,...fileActions,...ids('allTasks','newFile'),
      ...captures(mac,/MenuPath\(directory: nil, name: "([^"]+)"\)/g)]],
  ]
  for (const section of ['design','design-spec']) {
    related.push([section+'/审阅改稿/单篇与续改',single],
      [section+'/审阅改稿/批量审阅',bulk],[section+'/审阅改稿/处理冲突',conflicts])
  }
  for (const [scenario,labels] of [...controls.map(([s,names])=>['guide/'+s,names]),...related]) {
    const file='docs/'+scenario+'.md'
    const page=pages.get(file)
    if (!page) { report(file,'缺少控件核对页面，请核对场景路径'); continue }
    const available=new Set(labels.filter(Boolean).map(normalize))
    const checked=new Set()
    let skip=0
    for (const [i,line] of page.prose.split('\n').entries()) {
      const depth=line.match(/^#+(?= )/)?.[0].length
      if (depth && (!skip || depth<=skip)) skip=/后续|计划|未来|暂缓|历史记录/.test(line)?depth:0
      if (skip) continue
      for (const match of line.matchAll(/「([^「」\n]+)」/g)) {
        const label=match[1],prefix=line.slice(0,match.index)
        if (label==='…' || /(?:说|例如|示例)[：:]?$/.test(prefix)) continue
        if (scenario==='guide/协作改稿/指定改稿范围' && /^- 「.+[。！？]」$/.test(line)) continue
        if (scenario==='guide/开始写作/设置草稿箱' && prefix.endsWith('工程是')) continue
        if (scenario==='guide/管理任务与文件/切换任务与文档' && label==='移动到工程') continue // Codex menu
        if (checked.has(label)) continue
        checked.add(label)
        count++
        if (!available.has(normalize(label)))
          report(file+':'+(i+1),'当前场景未找到「'+label+'」，请核对控件是否删除、改名或需要更新提取规则')
      }
    }
  }
  return count
}
