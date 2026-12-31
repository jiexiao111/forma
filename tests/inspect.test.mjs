import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,renameSync,rmSync,symlinkSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {inspect,formatImpact} from '../scripts/inspect.mjs'

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'forma-impact-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd:root,encoding:'utf8'})
  const put=(file,text)=>{
    mkdirSync(dirname(join(root,file)),{recursive:true})
    writeFileSync(join(root,file),text)
  }
  git('init','-q')
  put('.gitignore','ignored.js\n')
  put('service/sample-action.mjs','export const review=1')
  put('web/sampleaction.js','export default 0')
  put('tests/check.test.mjs',"import '../service/sample-action.mjs'")
  put('tests/ui/check.mjs',"await import('../../web/sampleaction.js')")
  put('docs/engineering/示例操作.md','service/sample-action.mjs web/sampleaction.js\n[依据](../architecture/审阅.md)')
  put('docs/architecture/审阅.md','# 依据')
  put('docs/guide/示例操作.md','点击「原名称」')
  put('web/index.html','<button>原名称</button>')
  git('add','.')
  git('commit','-qm','base')
  return {root,put,git}
}

test('查询代码、测试、场景说明与依据，区分关联证据',t=>{
  const {root}=fixture(t)
  assert.deepEqual(inspect(root).items,[])
  const result=inspect(root,{feature:'sample-action'})
  assert.equal(result.items.length,2)
  const [server,web]=result.items
  assert(server.tests.some(x=>x.file==='tests/check.test.mjs'))
  assert(web.tests.some(x=>x.file==='tests/ui/check.mjs'))
  assert(server.docs.some(x=>x.file==='docs/guide/示例操作.md' && x.reason.includes('同名')))
  assert(server.docs.some(x=>x.file==='docs/architecture/审阅.md'))
  assert(inspect(root,{file:'docs/engineering/示例操作.md'}).items[0].code.some(x=>x.file===server.path))
  assert.throws(()=>inspect(root,{file:'../outside'}),/未找到/)
})

test('暂存快照隔离工作区，控件增删、未跟踪文件和忽略项',t=>{
  const {root,put,git}=fixture(t)
  put('web/index.html','<button>新名称</button>')
  git('add','web/index.html')
  put('web/index.html','<button>未暂存</button>')
  put('service/新增 文件.mjs','export default 42')
  put('web/ignored.js','')
  const stage=inspect(root,{staged:true})
  assert.equal(stage.items.length,1)
  assert.deepEqual(stage.items[0].controls.map(x=>x.name),['新名称','原名称'])
  assert.match(formatImpact(stage),/示例操作.md/)
  const live=inspect(root)
  assert.equal(live.items.length,2)
  assert.match(formatImpact(live),/未暂存/)
  const added=live.items.find(x=>x.status==='A')
  assert.deepEqual(added.gaps,['docs','tests'])
  assert.equal(added.path,'service/新增 文件.mjs')
})

test('评论按钮按名称匹配文档，数量和编号不属于控件名',t=>{
  const {root,put}=fixture(t)
  put('web/index.html','<button id="commentsToggle">评论<span id="commentCount" class="review-count">0</span></button>')
  put('docs/guide/示例操作.md','打开「评论」')
  const button=inspect(root).items.find(x=>x.path==='web/index.html').controls.find(x=>x.change==='新增')
  assert.equal(button.name,'评论')
  assert.deepEqual(button.docs,['docs/guide/示例操作.md'])
})

test('重命名和删除保留旧版本引用，不把已删除测试算作当前覆盖',t=>{
  const {root,git}=fixture(t)
  renameSync(join(root,'service/sample-action.mjs'),join(root,'service/other.mjs'))
  rmSync(join(root,'tests/check.test.mjs'))
  git('add','-A')
  git('commit','-qm','move')
  const changes=inspect(root,{base:'HEAD~1'}).items
  const old=changes.find(x=>x.path==='service/sample-action.mjs')
  assert.equal(old.status,'D')
  assert(old.tests.some(x=>x.removed && x.file==='tests/check.test.mjs'))
  assert(old.docs.some(x=>x.file==='docs/engineering/示例操作.md'))
  assert(old.gaps.includes('tests'))
  assert(changes.some(x=>x.path==='service/other.mjs' && x.status==='A'))
})

test('不跟随符号链接读取项目外的内容',t=>{
  const {root,put}=fixture(t)
  put('local.txt','service/sample-action.mjs')
  symlinkSync('../local.txt',join(root,'docs/链接.md'))
  assert.deepEqual(inspect(root,{file:'docs/链接.md'}).items[0].code,[])
})

test('按工作区或暂存内容生成版本、限制、格式和测试入口，不执行源码',t=>{
  const {root,put,git}=fixture(t)
  put('mac/Info.plist','<key>CFBundleVersion</key><string>7</string><key>CFBundleShortVersionString</key><string>1.2</string><key>LSMinimumSystemVersion</key><string>13</string>')
  put('service/library.mjs','export const MAX_BYTES=8*1024*1024')
  const assets="throw Error('禁止执行')\nconst imageTypes={'.png':'image/png'}\nconst textTypes=new Set(['.txt'])\nconst textLimit=1024\nconst imageLimit=2048\nconst uploadLimit="
  put('service/materials.mjs',assets+'4096')
  git('add','.')
  put('service/materials.mjs',assets+'8192')
  put('tests/new.test.mjs','throw Error()')
  const staged=inspect(root,{facts:true,staged:true}),live=inspect(root,{facts:true})
  assert.equal(staged.release.version,'1.2')
  assert.equal(staged.limitsBytes.uploadLimit,4096)
  assert.equal(live.limitsBytes.uploadLimit,8192)
  assert.deepEqual(live.preview,{images:['.png'],text:['.txt']})
  assert.deepEqual(staged.tests,['tests/check.test.mjs'])
  assert.deepEqual(live.tests,['tests/check.test.mjs','tests/new.test.mjs'])
  put('service/materials.mjs',assets+'getLimit()')
  assert.throws(()=>inspect(root,{facts:true}),/uploadLimit/)
})
