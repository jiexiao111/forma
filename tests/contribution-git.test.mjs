import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {contributionHeader,contributionPath} from '../service/contribution-index.mjs'
import {inspect,reportImpact,reportContributions} from '../scripts/inspect.mjs'
import {inspectContributions,formatContributions} from '../scripts/contribution-git.mjs'

const proof='docs/engineering/阅读.md',code='web/editor.js'
const row=(key='position',git='自动',summary='缩放后按原句定位')=>
  '| '+summary+' | [决策](../product/阅读.md "reading") | [验证](../engineering/阅读.md "'+key+'") | '+git+' |'
const table=(...rows)=>['# 技术贡献','',contributionHeader,...rows,''].join('\n')

function fixture(t,initialize=true) {
  const root=mkdtempSync(join(tmpdir(),'forma-contributions-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const env={...process.env}
  for (const key in env) if (key.startsWith('GIT_')) delete env[key]
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
    '-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd:root,encoding:'utf8',env}).trim()
  const put=(file,text)=>{mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),text)}
  const commit=()=>{
    git('add','.')
    git('commit','-qm','same message')
    return git('rev-parse','HEAD')
  }
  if (initialize) git('init','-q')
  put(contributionPath,table(row()))
  put(proof,'窗口缩放后，重新核对原句。')
  put('docs/product/阅读.md','# 阅读')
  put(code,"throw Error('不能运行被检查的源码')")
  return {root,git,put,commit,items:(staged=false)=>inspect(root,{contributions:true,staged}).items}
}

test('重放和后续提交按精确贡献行追溯，同一表格与证据上的新提交不能顶替旧提交',t=>{
  const {root,git,put,commit,items}=fixture(t)
  const original=commit()
  put(contributionPath,table(row('image','自动','按图内比例定位'),row()))
  put(proof,'新增图片位置核对。')
  put(code,'// image')
  const next=commit()
  put(code,'// unrelated')
  commit()
  const before=git('status','--porcelain')
  const report=inspectContributions(root)
  assert.deepEqual(report.items.map(i=>i.commit),[next,original])
  assert.deepEqual(items(),report.items)
  assert.deepEqual(items(true),report.items)
  const line=report.items[1]
  assert.equal(line.status,'linked')
  assert.equal(line.pending,false)
  assert.equal(line.decision,'reading')
  assert.equal(line.evidence,proof)
  assert(original.startsWith(line.short) && line.short.length>=7)
  const output=formatContributions(report)
  for (const token of [line.short,proof,'reading','position']) assert(output.includes(token))
  assert.equal(git('status','--porcelain'),before)
  assert.equal(readFileSync(join(root,contributionPath),'utf8'),table(row('image','自动','按图内比例定位'),row()))
  const linked=inspect(root,{file:contributionPath}).items[0].docs
  assert(linked.some(i=>i.file===proof && i.reason==='文档链接'))
  assert(linked.some(i=>i.file==='docs/product/阅读.md' && i.reason==='文档链接'))
})

test('未提交的改行不沿用原编号，暂存区和工作区分别读取贡献与依据，不执行外部转换',t=>{
  const {root,git,put,commit,items}=fixture(t)
  const original=commit()
  put('.gitattributes','*.md diff=unsafe\n')
  git('config','diff.unsafe.textconv','touch RUN')
  put(contributionPath,table(row('position','自动','改过的摘要')))
  assert.equal(items()[0].status,'pending')
  assert.equal(items(true)[0].commit,original)
  git('add',contributionPath)
  put(contributionPath,table(row()))
  assert.equal(items(true)[0].commit,null)
  assert.equal(items()[0].commit,original)
  rmSync(join(root,proof))
  symlinkSync('../../web/editor.js',join(root,proof))
  assert.match(items()[0].reason,/缺少工程依据/)
  assert.equal(items(true)[0].status,'pending')
  git('add',proof)
  assert.match(items(true)[0].reason,/缺少工程依据/)
  assert.equal(existsSync(join(root,'RUN')),false)
})

test('仅补文档、仅补测试或只改另一份依据时，不能自动认作交付',t=>{
  const {put,commit,items}=fixture(t)
  put(contributionPath,table())
  commit()
  put(contributionPath,table(row()))
  put(proof,'工程说明')
  put('tests/position.test.mjs','// tests only')
  put('service/README.md','# 说明')
  commit()
  assert.match(items()[0].reason,/没有实现变更/)
  put(contributionPath,table(row('position','自动','复验原句')))
  put('docs/engineering/另一篇.md','同一目录其他依据')
  put(code,'// changed')
  commit()
  assert.match(items()[0].reason,/对应工程依据/)
  put(proof,'稍后补齐')
  put(code,'// changed again')
  commit()
  assert.equal(items()[0].commit,null)
})

test('空白证据与原样改名都不算有效变更，补齐旧占位表后才有贡献行',t=>{
  const {git,put,commit,items}=fixture(t)
  put(contributionPath,'')
  commit()
  put(contributionPath,table(row()))
  assert.equal(items()[0].status,'pending')
  put(proof,' \n')
  put(code,'const value=1')
  commit()
  put(proof,'补写验证结果')
  assert.match(items()[0].reason,/对应工程依据/)
  put(contributionPath,table(row('position','自动','切换后按原句定位')))
  git('mv',code,'web/renamed.js')
  commit()
  assert.match(items()[0].reason,/没有实现变更/)
})

test('补录历史时支持后补工程说明，排除文档提交、非提交对象、其他分支及虚构编号',t=>{
  const {put,git,commit,items}=fixture(t)
  put(contributionPath,table())
  const first=commit()
  git('checkout','-qb','other')
  put(code,'// other')
  const other=commit()
  git('checkout','-q','-')
  put('scripts/action.mjs','// impl')
  const impl=commit()
  put(proof,'后补的说明')
  const docs=commit()
  const blob=git('rev-parse','HEAD:'+proof)
  const ids=[impl.slice(0,7),first,docs,other,blob,'0000000']
  put(contributionPath,table(...ids.map((id,i)=>row('k'+i,id))))
  const result=items()
  assert.deepEqual(result.map(i=>i.commit),[impl,first,null,null,null,null])
  assert(result.every(i=>i.pending))
  assert.match(result[2].reason,/没有实现变更/)
  assert.match(result[3].reason,/当前历史/)
  commit()
  assert(items().every(i=>i.pending===false))
})

test('浅克隆的截断点不冒充首次交付，缺少历史、索引或工程记录时给出提示',t=>{
  const {root,git,put,commit,items}=fixture(t)
  assert.equal(items()[0].commit,null)
  put(contributionPath,table())
  commit()
  put(contributionPath,table(row()))
  commit()
  git('clone','--quiet','--depth=1',pathToFileURL(root).href,'shallow')
  const [entry]=inspectContributions(join(root,'shallow')).items
  assert.equal(entry.commit,null)
  assert.match(entry.reason,/历史不足/)
  const archive=fixture(t,false)
  assert.match(archive.items()[0].reason,/非 Git/)
  assert.equal(archive.items(true).length,0)
  const log=[]
  t.mock.method(console,'log',text=>log.push(text))
  reportImpact(root)
  assert(log.some(s=>s.includes('技术贡献') && s.includes('--contributions')))
  archive.put(contributionPath,table())
  assert.equal(reportContributions(archive.root).items.length,0)
  rmSync(join(archive.root,contributionPath))
  assert.equal(reportContributions(archive.root).items.length,0)
})
