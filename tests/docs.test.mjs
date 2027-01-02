import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdirSync,mkdtempSync,rmSync,cpSync,readFileSync,writeFileSync,appendFileSync,readdirSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {checkDocs} from '../scripts/check-docs.mjs'

const project=fileURLToPath(new URL('../',import.meta.url))

test('文档链接、目录与架构资源', t=>{
  const result=checkDocs(project)
  t.diagnostic(result.summary)
  for (const warning of result.warnings) t.diagnostic(warning)
  assert.deepEqual(result.errors,[])
})

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'forma-doc-fixture-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for (const name of [...readdirSync(project).filter(s=>s.endsWith('.md')),'docs','tests','scripts','web','mac','service','skills']) {
    cpSync(join(project,name),join(root,name),{recursive:true,filter:src=>!src.endsWith('/node_modules')})
  }
  return root
}

test('工程选择核对优先级、一次性与取消后果，历史材料不能充当现行规则',t=>{
  const root=fixture(t)
  const sessions='docs/product/AI 协作/会话管理/'
  const engineering=join(root,'docs/engineering/Codex 协作/工作目录核验.md')
  const old='若最近匹配的目录属于多个工程，只有默认工程在其中时才优先选它，否则提示用户指定。'
  appendFileSync(engineering,'\n<!-- '+old+' -->\n\n## 历史规则\n\n'+old+'\n')
  assert.deepEqual(checkDocs(root).errors,[])
  appendFileSync(engineering,'\n## 当前规则\n\n'+old+'\n')
  const changes=[
    [sessions+'首次关联.md','先保留以它为主目录的工程','先选附加目录','同层主目录'],
    [sessions+'首次关联.md','默认工程在候选中才优先','总是选默认工程','剩余候选'],
    [sessions+'切换与解绑.md','优先沿用当前工程','按目录匹配','工作台手动新建'],
    [sessions+'切换与解绑.md','「所有文件」新建按','所有入口都按','所有文件按目录'],
    [sessions+'默认模式.md','取消就不会新建','取消也会新建','中止自动新建'],
    [sessions+'会话关联.md','不修改默认工程','修改默认工程','默认设置和权限'],
    [sessions+'归档与恢复.md','仍保留归档状态','自动撤销归档','已完成的归档'],
    ['docs/guide/开始写作/打开文档.md','不新建会话','仍新建会话','取消不新建'],
    ['docs/guide/管理任务与文件/切换任务与文档.md','不会在目标文件夹新建空稿','新建空稿','取消改绑'],
  ]
  for (const [file,before,after] of changes) {
    const path=join(root,file),doc=readFileSync(path,'utf8')
    assert(doc.includes(before),file+' '+before)
    writeFileSync(path,doc.replace(before,after)+'\n<!-- '+before+' -->\n')
  }
  const errors=checkDocs(root).errors
  for (const [file,,,label] of changes)
    assert(errors.some(e=>e.includes(file) && e.includes(label)),errors.join('\n'))
  assert(errors.some(e=>e.includes('工作目录核验.md') && e.includes('过时的默认工程')))
})

test('工程选择反查原生菜单和服务，其他窗口的取消和已注释的处理不能替代',t=>{
  const root=fixture(t)
  const ui=join(root,'mac/Forma.swift'),service=join(root,'service/project-choice.mjs')
  const original=readFileSync(ui,'utf8')
  const cancel='menu.addItem(withTitle: "取消", action: #selector(select(_:))'
  writeFileSync(ui,original.replace(cancel,cancel.replace('取消','返回')).replace('（仅本次）','')+'\n'+cancel+'\n')
  writeFileSync(service,readFileSync(service,'utf8').replace('row=>row.primary','row=>!row.primary')
    .replace('if (!selected) throw new ProjectCancelled()','// if (!selected) throw new ProjectCancelled()'))
  const errors=checkDocs(root).errors
  for (const label of ['当前场景未找到「取消」','临时选择提示','主目录筛选','取消选择处理'])
    assert(errors.some(e=>e.includes(label)),errors.join('\n'))
})

test('选区排版双向核对，删除、改名和新增必须同步产品说明', t=>{
  const root=fixture(t)
  const ui=join(root,'web/index.html')
  const file='docs/product/文档创作/编辑与阅读.md'
  const editor=join(root,file)
  const html=readFileSync(ui,'utf8'),doc=readFileSync(editor,'utf8')
  const button=html.match(/<button [^>]*aria-label="删除线"[^>]*>.*?<\/button>/)?.[0]
  assert.ok(button)
  const removed=html.replace(button,'')
  writeFileSync(ui,removed)
  const missing=checkDocs(root).errors
  assert.equal(missing.length,1,missing.join('\n'))
  assert(missing[0].includes(file) && missing[0].includes('仍列出「删除线」'))

  // A comment, an unrelated button or a mention outside the list is not a match.
  const renamed=button.replace('aria-label="删除线"','aria-label="划除"')
  writeFileSync(ui,html.replace(button,renamed+'<!--'+button+'-->')+button)
  appendFileSync(editor,'\n划除\n')
  const mismatch=checkDocs(root).errors
  assert(mismatch.some(e=>e.includes('仍列出「删除线」')))
  assert(mismatch.some(e=>e.includes('清单缺少「划除」')))

  writeFileSync(ui,removed)
  writeFileSync(editor,doc.replace('、删除线',''))
  assert.deepEqual(checkDocs(root).errors,[])
  writeFileSync(ui,html)
  assert(checkDocs(root).errors.some(e=>e.includes('清单缺少「删除线」')))
})

test('评论入口、投递和恢复双向核对，不把选文评论混入 Markdown 排版',t=>{
  const root=fixture(t)
  const page=join(root,'docs/guide/协作改稿/发送选文评论.md')
  const ui=join(root,'web/index.html')
  const doc=readFileSync(page,'utf8'),html=readFileSync(ui,'utf8')
  const removed=html.replace(/<button [^>]*id="(?:addComment|commentMain|commentSide)"[^>]*>.*?<\/button>/g,'')
  writeFileSync(ui,removed.replace('>恢复为草稿<','>解锁评论<'))
  const errors=checkDocs(root).errors
  for(const label of ['添加评论','发送到主聊','发送到侧聊','恢复为草稿','解锁评论'])
    assert(errors.some(e=>e.includes('发送选文评论.md') && e.includes('「'+label+'」')),errors.join('\n'))
  assert(errors.some(e=>e.includes('data-comment')))
  assert(!errors.some(e=>e.includes('排版清单')))
  writeFileSync(ui,html)
  writeFileSync(page,doc.replace('「合并评论」','合并').replace('不会自动重发','自动重发')
    .replace('转交主聊','自动提交').replace('不会撤回','可以撤回'))
  appendFileSync(join(root,'docs/guide/协作改稿/指定改稿范围.md'),'\n选区工具栏只用于排版。\n')
  appendFileSync(join(root,'docs/product/AI 协作/协作改稿/提出修改.md'),'\n选区工具栏只调整排版。\n')
  const issues=checkDocs(root).errors
  for (const label of ['合并评论','不自动重发','不会撤回','用户转交主聊'])
    assert(issues.some(e=>e.includes(label)),issues.join('\n'))
  assert.equal(issues.filter(e=>e.includes('选文评论入口和侧聊回稿方式')).length,2)
})

test('反查不同场景的旧入口，其他窗口、注释、示例和计划不能冒充当前操作', t=>{
  const root=fixture(t)
  const change=(file,before,after)=>{
    const path=join(root,file),body=readFileSync(path,'utf8')
    assert(body.includes(before),file+' '+before)
    writeFileSync(path,body.replace(before,after))
  }
  // Keep old and new names in the guide to exercise the reverse check alone.
  change('web/index.html','>批量拒绝</button>','>拒绝所选</button>')
  const batch='docs/guide/协作改稿/批量审阅.md'
  change('web/index.html','<option value="spec">按决策复核</option>','<option value="spec">按功能</option>')
  appendFileSync(join(root,batch),'\n切换到「按决策复核」。点「需要调整」。\n')
  appendFileSync(join(root,batch),'\n点击「拒绝所选」。\n说「示例要求」。\n## 后续计划\n点「未来按钮」。\n')
  change('web/index.html','id="returnFolder"','id="removedReturnFolder"')
  change('web/index.html','id="linkFolder"','id="removedLinkFolder"')
  change('mac/FilesWindow.swift',' : "在 Codex 中打开"',' : "在 Codex 中查看"')
  change('web/index.html','id="reconnect"','id="removedReconnect"')
  change('web/index.html','id="newThread"','id="removedNewThread"')
  change('mac/FilesWindow.swift','menu.addItem(withTitle: "新建会话"','menu.addItem(withTitle: "新对话"')
  for (const page of ['管理任务与文件/浏览所有文件','管理会话/更新与恢复'])
    appendFileSync(join(root,'docs/guide/'+page+'.md'),'\n点「新建会话」。\n')
  change('web/index.html','id="overwrite"','id="removedOverwrite"')
  change('web/materials.js','class="mat-add"','class="retired"')
  change('web/taskreview.js',"'全部折叠'","'收起所有'")
  change('web/taskreview.js',"button(actions,'需要调整'","button(actions,'提出调整'")
  change('web/bind.js',"'确认改绑'","'改绑'")
  change('web/zoom.js','>适应窗口</button>','>适应屏幕</button>')
  change('mac/FilesWindow.swift','"拷贝文件路径"','"复制文件路径"')
  change('mac/Forma.swift','add(menu, "打开文档…"','add(menu, "打开稿件…"')
  change('mac/Forma.swift','"新建文档", "square.and.pencil", #selector(createDraft)','"独立草稿", "square.and.pencil", #selector(createDraft)')
  appendFileSync(join(root,'docs/guide/开始写作/打开文档.md'),'\n在草稿箱点「新建文档」。\n')
  change('web/workspace.js',"'移动到…'","'移动文档…'")
  change('web/tablemenu.js',"'左对齐'","'靠左'")
  appendFileSync(join(root,'docs/guide/编辑与排版/编辑表格.md'),'\n点「左对齐」。\n')
  appendFileSync(join(root,'web/workspace.js'),"\n// ['move'+type,'moveIcon','移动到…',move]\n")
  const errors=checkDocs(root).errors
  assert(errors.some(e=>e.includes('开始写作/打开文档.md') && e.includes('「新建文档」')))
  const reverse=errors.filter(e=>e.includes('当前场景未找到'))
  for (const [file,name] of [
    [batch,'按决策复核'],[batch,'批量拒绝'],[batch,'需要调整'],['design/审阅改稿/批量审阅','批量拒绝'],['design-spec/审阅改稿/批量审阅','全部折叠'],
    ['product/AI 协作/协作改稿/批量审阅','全部折叠'],['更新与恢复','重新连接'],
    ['切换模式与快捷键','用我的内容覆盖'],['引用素材','添加素材'],['绑定已有会话','确认改绑'],
    ['浏览所有文件','新建会话'],['更新与恢复','新建会话'],
    ['浏览所有文件','适应窗口'],['整理与删除','拷贝文件路径'],['开始写作/README','打开文档…'],
    ['开始写作/打开文档','在 Codex 中打开'],['切换任务与文档','返回原任务'],['切换任务与文档','关联此文件夹'],
    ['整理与删除','移动到'],['编辑表格','左对齐'],
  ]) assert(reverse.some(e=>e.includes(file) && e.includes('「'+name)),file+' '+name+'\n'+errors.join('\n'))
  assert(!errors.some(e=>/未来按钮|示例要求|未找到「拒绝所选」/.test(e)))
})

function modify(root) {
  return (file,pattern,replacement)=>{
    const path=join(root,file),source=readFileSync(path,'utf8')
    const changed=source.replace(pattern,replacement)
    assert.notEqual(changed,source,file)
    writeFileSync(path,changed)
  }
}

test('只读收稿核对 Web、Mac 与文档提示，源码入口删除后注释不能冒充实现', t=>{
  const root=fixture(t),change=modify(root)
  change('web/app.js','正文先审阅。','仅限当前篇。')
  change('mac/Service.swift','保存文本素材无需确认','保存素材需确认')
  change('web/materials.js','aria-label="刷新素材"','aria-label="重载素材"')
  change('service/cli.mjs',"action==='prepare'","action==='prepareOld'")
  change('service/material-reader.mjs','=prepareReview(','=renamed(')
  change('service/workbench.mjs','=>collectReadonly(','=>other(')
  appendFileSync(join(root,'service/workbench.mjs'),'\n// turn=>collectReadonly(view)\n')
  change('service/readonly-delivery.mjs','base.receipt!==batch.receipt','false // base.receipt!==batch.receipt\n  ')
  change('service/agent-documents.mjs','delivery?.commitMaterials()','/* delivery?.commitMaterials() */')
  change('service/materials.mjs','md|markdown|txt','md|txt')
  const errors=checkDocs(root).errors
  for (const name of ['web/app.js','mac/Service.swift','web/materials.js','service/cli.mjs',
    'service/material-reader.mjs','service/workbench.mjs','service/readonly-delivery.mjs',
    'service/agent-documents.mjs','docs/product/素材管理/使用参考资料.md','docs/engineering/素材与引用/README.md'])
    assert(errors.some(e=>e.startsWith(name+'  只读收稿')),name+'\n'+errors.join('\n'))
})

test('只读收稿区分自动收取和接受，防止新旧权限说明并存，保留历史和示例', t=>{
  const root=fixture(t),change=modify(root)
  const guide='docs/guide/协作改稿/指定改稿范围.md'
  const storage='docs/engineering/文档与存储/多层目录送审.md'
  const assets='docs/product/素材管理/使用参考资料.md'
  const old='只读会话不能修改素材。'
  appendFileSync(join(root,guide),['','只读会话不能直接改写正文。<!-- '+old+' -->','~~~md',old,'~~~',
    '<!-- '+old+' -->','## 历史记录',old,'### 旧版',old,'## 后续计划',old,''].join('\n'))
  assert.deepEqual(checkDocs(root).errors,[])
  appendFileSync(join(root,guide),'\n## 当前操作\n'+old+'只读会话可直接改写正文。\n')
  appendFileSync(join(root,storage),'\n创建目录和批量送审仅供绑定了任务文件夹的普通会话使用。\n')
  appendFileSync(join(root,'DESIGN.md'),'\n只读会话不能批量送审。\n')
  appendFileSync(join(root,'docs/architecture/文档与存储/任务与目录.md'),'\n正式版仍只对当前篇改稿。\n')
  change(guide,'接受后才写入正文','正文自动接受')
  change(storage,'重新读取并准备','继续提交')
  change(assets,'每份最多 512 KB','每份最多 1024 KB')
  change(assets,'仍须在原文档送审','无需送审')
  change('docs/design/会话管理/页面与权限.md','正文先审阅。','')
  const errors=checkDocs(root).errors
  for (const hint of ['只读会话不能修改素材','只读会话可直接改写正文','只读会话不能批量送审','创建目录和批量送审仅供',
    '正式版仍只对当前篇改稿','正文须接受后写入','版本变化后重新读取','单份文本素材上限',
    '已登记的素材仍须送审','请同步只读权限提示'])
    assert(errors.some(e=>e.includes(hint)),hint+'\n'+errors.join('\n'))
})

test('从同一份快照核对控件、服务上限与审阅规则，区分计划和当前行为', t=>{
  const root=fixture(t),change=modify(root)
  change('web/index.html','>批量拒绝</button>','>拒绝所选</button>')
  change('service/materials.mjs',/uploadLimit\s*=\s*32/,'uploadLimit=16')
  change('docs/guide/编辑与排版/引用素材.md','512 KB','512 MB')
  change('docs/guide/协作改稿/批量审阅.md',/拒绝会?清除选中的冲突建议/,'批量拒绝也跳过冲突')
  change('docs/design/审阅改稿/批量审阅.md','跳过冲突','不会跳过冲突')
  change('docs/guide/协作改稿/逐条审阅.md','「全部接受」','`「全部接受」`')
  change('PRODUCT.md','## 已实现的能力','## 已实现的能力\n\n可以导出 HTML。\n\n在浮动工具栏中选择「润色」。')
  appendFileSync(join(root,'README.md'),[
    '', '`导出 HTML`', '~~~md','可以导出 HTML。','~~~',
    '尚未支持 HTML 导出。','批量拒绝不会跳过冲突。','## 后续计划','支持导出 HTML。','',
  ].join('\n'))
  const {errors,warnings}=checkDocs(root)
  assert(errors.some(e=>e.startsWith('docs/design/审阅改稿/批量审阅.md') && e.includes('批量接受跳过冲突')))
  for (const hint of ['拒绝所选','uploadLimit，服务端为 16 MB','textLimit，服务端为 512 KB','批量拒绝包含所选冲突','缺少 「全部接受」'])
    assert(errors.some(e=>e.includes(hint)),errors.join('\n'))
  for (const hint of ['文档导出','选区工具栏','拒绝操作'])
    assert(warnings.some(w=>w.includes(hint)),warnings.join('\n'))
  assert(!warnings.some(w=>w.startsWith('README.md:')),warnings.join('\n'))
})

test('识别断链、导航缺口、架构图差异和无效脚本，忽略 Markdown 示例', t=>{
  const root=fixture(t)
  const file=join(root,'README.md')
  appendFileSync(file,[
    '', '## 附录', '[中文](#%E9%99%84%E5%BD%95)', '[断链](缺页.md)', '[锚点](#缺少标题)',
    '[测试](tests/ui/reader.mjs)', '[引用][示例]', '', '[示例]: 不存在.md',
    '', '`[演示](忽略.md)`', '', '```md','![忽略](忽略.png)','```','',
  ].join('\n'))
  const repeated='保留设计取舍、权限边界、失败后的恢复路径和可复现的验证条件，修改时先核对实际行为，再对照'
  appendFileSync(file,'\n'+repeated+'**[说明](PRODUCT.md)**。\n\n当前共有 123 篇文档。\n\n当时通过 320 项测试。\n')
  appendFileSync(join(root,'PRODUCT.md'),'\n'+repeated+'[说明](README.md)。\n')
  const plist=join(root,'mac/Info.plist')
  writeFileSync(plist,readFileSync(plist,'utf8').replace('CFBundleShortVersionString','gone'))
  writeFileSync(join(root,'docs/design/未配对.md'),'# 未配对\n')
  rmSync(join(root,'docs/collaboration/文档检查.md'),{force:true})
  const agent=join(root,'AGENTS.md')
  writeFileSync(agent,readFileSync(agent,'utf8').replaceAll('docs/collaboration/README.md','README.md'))
  writeFileSync(join(root,'design-spec.md'),'# 重复入口\n')
  for (const home of ['AGENTS.md','DESIGN.md']) {
    const path=join(root,home)
    writeFileSync(path,readFileSync(path,'utf8').replaceAll('docs/design-spec/README.md','design-spec.md'))
  }
  rmSync(join(root,'docs/guide/开始写作/README.md'))
  writeFileSync(join(root,'docs/散落的资源.svg'),'<svg/>')
  appendFileSync(join(root,'docs/collaboration/maintenance-prompts.md'),'\n请读 docs/maintenance-prompts.md\n')
  const html=join(root,'docs/architecture/forma-architecture.html')
  writeFileSync(html,readFileSync(html,'utf8').replace(/data-node-label="[^"]+"/,'data-node-label="过期名称"'))
  writeFileSync(join(root,'tests/ui/reader.mjs'),'const =')
  const section=join(root,'docs/guide/开始写作/示例/子目录')
  mkdirSync(section,{recursive:true})
  writeFileSync(join(section,'README.md'),'# 示例\n')
  writeFileSync(join(section,'short.md'),'# 短文\n')
  writeFileSync(join(root,'docs/guide/长文.md'),'# 长文\n'+'字'.repeat(601))
  const prompt=join(root,'docs/collaboration/maintenance-prompts.md')
  writeFileSync(prompt,readFileSync(prompt,'utf8').replace('## 05 ','## 06 '))
  const {errors,warnings}=checkDocs(root)
  const result=errors.join('\n')
  assert.match(result,/无法提取项目数据.*version/)
  assert(warnings.some(w=>w.includes('有相同段落') && w.includes('PRODUCT.md:') && w.includes('README.md:')))
  assert.equal(warnings.filter(w=>w.includes('当前数量')).length,1)
  assert.match(result,/周期整理专项须按/)
  for (const hint of ['建议使用中文场景名','只有一篇短正文','目录超过三级','超过 600 字'])
    assert(warnings.some(w=>w.includes(hint)),hint)
  assert(result.includes('docs/散落的资源.svg  请将文件归入对应的文档子目录'),result)
  assert.match(result,/周期整理指令仍引用旧路径/)
  assert(result.includes('AGENTS.md  缺少导航 → docs/collaboration/README.md'),result)
  assert(result.includes('缺少协作规范 docs/collaboration/文档检查.md'),result)
  assert.match(result,/重复的规范首页/)
  for (const home of ['AGENTS.md','DESIGN.md'])
    assert(result.includes(home+'  缺少导航 → docs/design-spec/README.md'),result)
  for (const message of ['缺页.md','缺少标题','无法直接预览','不存在.md','未配对.md','缺少 README.md',
    '从首页不可达','与 SVG','reader.mjs  [stdin]']) assert(result.includes(message),result)
  assert.doesNotMatch(result,/忽略|%E9%99%84/)
})

test('Skill 可作决策和贡献出处，核对锚点及正文链接，拒绝相邻文档和符号链接',async t=>{
  const {indexPath,parseIndex}=await import('../service/decision-index.mjs')
  const {contributionPath,parseContributions}=await import('../service/contribution-index.mjs')
  const root=fixture(t),skill='skills/example-skill/SKILL.md',dir=join(root,'skills/example-skill')
  mkdirSync(dir)
  writeFileSync(join(root,skill),'---\nname: example-skill\n---\n\n# 示例\n\n[首页](../../README.md)\n')
  const index=join(root,indexPath),work=join(root,contributionPath)
  const decisions=parseIndex(readFileSync(index,'utf8')),contributions=parseContributions(readFileSync(work,'utf8'))
  const link='[决策](../../'+skill+' "skill-test")'
  decisions.rows.set('skill-test','| 2026-12-31 | 现行 | '+link+' |')
  contributions.rows.set('test-proof','| 示例验证 | '+link+' | [验证](../engineering/开发与测试/构建与回归.md "test-proof") | 自动 |')
  writeFileSync(index,decisions.render())
  writeFileSync(work,contributions.render())
  const home=join(root,'README.md')
  appendFileSync(home,'\n[用法]('+skill+'#示例) · [Forma](skills/forma/SKILL.md)\n')
  assert.deepEqual(checkDocs(root).errors,[])

  writeFileSync(join(dir,'README.md'),'# 相邻文档\n')
  symlinkSync(dir,join(root,'skills/other'))
  mkdirSync(join(root,'skills/linked'))
  symlinkSync(join(root,skill),join(root,'skills/linked/SKILL.md'))
  appendFileSync(join(root,skill),'\n[缺失](missing.md)\n')
  for (const target of [skill+'#不存在','skills/example-skill/README.md','skills/other/SKILL.md','skills/linked/SKILL.md'])
    appendFileSync(home,'\n[异常]('+target+')\n')
  const errors=checkDocs(root).errors.join('\n')
  for (const issue of ['锚点不存在 '+skill+'#不存在','目标不在文档目录 skills/example-skill/README.md',
    '越界 skills/other/SKILL.md','越界 skills/linked/SKILL.md',skill+':9  目标缺失、为空或越界 missing.md'])
    assert(errors.includes(issue),errors)
})

test('关键决策索引核对来源、表头、日期、状态、重复标识和协作入口',async t=>{
  const {indexHeader,indexPath,parseIndex}=await import('../service/decision-index.mjs')
  const root=fixture(t),file=join(root,indexPath)
  const original=existsSync(file) && readFileSync(file,'utf8')
  const initial=original ? [...parseIndex(original).rows.values()] : []
  const row='| 2026-12-31 | 现行 | [复核范围](SPEC%20复核.md "spec") |'
  const write=(rows,header=indexHeader)=>writeFileSync(file,'# 关键决策\n\n[返回](README.md)\n\n'+[header,...initial,rows].join('\n')+'\n')
  for (const name of ['docs/collaboration/README.md','docs/collaboration/SPEC 复核.md']) {
    appendFileSync(join(root,name),'\n[关键决策](关键决策.md)\n')
  }
  const agents=join(root,'AGENTS.md')
  writeFileSync(agents,readFileSync(agents,'utf8').replaceAll('('+indexPath+')','(docs/collaboration/README.md)'))
  write(row)
  assert(checkDocs(root).errors.some(e=>e.includes('AGENTS.md') && e.includes(indexPath)))
  appendFileSync(agents,'\n[关键决策]('+indexPath+')\n')
  assert.deepEqual(checkDocs(root).errors,[])
  for (const rows of [row+'\n'+row,row+'\n\n'+row,row.replace('12-31','02-31'),row.replace('现行','待审')]) {
    write(rows)
    assert(checkDocs(root).errors.some(e=>e.includes('关键决策表头')))
  }
  write(row,'| 旧表头 |')
  assert(checkDocs(root).errors.some(e=>e.includes('关键决策表头')))
  write(row.replace('SPEC%20复核.md','不存在.md'))
  assert(checkDocs(root).errors.some(e=>e.includes('目标缺失') && e.includes('不存在.md')))
})

test('技术贡献须能沿决策标识回到对应原文，另有独立的工程验证记录',async t=>{
  const {indexHeader,indexPath}=await import('../service/decision-index.mjs')
  const {contributionHeader,contributionPath}=await import('../service/contribution-index.mjs')
  const root=fixture(t)
  const link='[决策](SPEC%20复核.md "spec")'
  const evidence='[验证](../engineering/开发与测试/构建与回归.md "build")'
  const row='| 先核验隔离再安装 | '+link+' | '+evidence+' | 自动 |'
  const write=body=>writeFileSync(join(root,contributionPath),'# 技术贡献\n\n[返回](README.md)\n\n'+contributionHeader+'\n'+body+'\n')
  writeFileSync(join(root,indexPath),'# 关键决策\n\n[返回](README.md)\n\n'+indexHeader+
    '\n| 2026-12-31 | 现行 | [复核范围](SPEC%20复核.md "spec") |\n')
  for (const [name,dest] of [['AGENTS.md',indexPath],['AGENTS.md',contributionPath],
    ['docs/collaboration/README.md','关键决策.md'],['docs/collaboration/README.md','技术贡献.md'],
    ['docs/collaboration/SPEC 复核.md','关键决策.md'],['docs/collaboration/开发与交付.md','技术贡献.md']])
    appendFileSync(join(root,name),'\n[查阅]('+dest+')\n')
  write(row)
  assert.deepEqual(checkDocs(root).errors,[])
  write(row.replace('"spec"','"absent"'))
  assert(checkDocs(root).errors.some(e=>e.includes('关键决策标识与出处不符')))
  write(row.replace('SPEC%20复核.md','文档检查.md'))
  assert(checkDocs(root).errors.some(e=>e.includes('关键决策标识与出处不符')))
  write(row.replace('构建与回归.md','无此证据.md'))
  assert(checkDocs(root).errors.some(e=>e.includes('缺少工程验证依据')))
  for (const bad of [row+'\n'+row,row.replace('自动','HEAD'),row.replace('../engineering/开发与测试/构建与回归.md','README.md')]) {
    write(bad)
    assert(checkDocs(root).errors.some(e=>e.includes('技术贡献表头')))
  }
})

test('Backlog 只要求顶层索引，子目录仍检查可达性和链接',t=>{
  const root=fixture(t)
  const index=join(root,'docs/backlog/README.md')
  const folder=join(root,'docs/backlog/需求/归档')
  mkdirSync(folder,{recursive:true})
  const file=join(folder,'清单.md')
  writeFileSync(file,'# 清单\n')
  assert(checkDocs(root).errors.some(e=>e.includes('清单.md') && e.includes('从首页不可达')))
  appendFileSync(index,'\n[清单](需求/归档/清单.md)\n')
  assert.deepEqual(checkDocs(root).errors,[])
  appendFileSync(file,'\n[失效](缺页.md)\n')
  mkdirSync(join(root,'docs/backlog-old/需求'),{recursive:true})
  const errors=checkDocs(root).errors
  assert(errors.some(e=>e.includes('缺页.md')))
  assert(errors.some(e=>e.includes('docs/backlog-old/需求') && e.includes('缺少 README.md')))
  rmSync(index)
  assert(checkDocs(root).errors.some(e=>/^docs\/backlog\s+缺少 README\.md/.test(e)))
})
