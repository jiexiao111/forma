import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

// Standalone control only. A failed sandbox launch cannot establish file protection.
test('macOS process policy distinguishes runtime output formats and preserves ordinary operations',
  {skip:process.platform!=='darwin'},t=>{
  const cwd=mkdtempSync('/private/tmp/forma-session-probe-')
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  assert.match(cwd,/^\/private\/tmp\/forma-session-probe-[a-zA-Z0-9]+$/)
  const put=(path,data)=>writeFileSync(join(cwd,path),data)
  const read=path=>readFileSync(join(cwd,path),'utf8')
  mkdirSync(join(cwd,'task/sub/deep'),{recursive:true})
  mkdirSync(join(cwd,'task-sibling'))
  for (const path of ['task/original.md','task/summary.md','task/sub/deep/note.MD',
    'task/sub/deep/report.md','task/sub/deep/report.txt','task/ok.js','task-sibling/note.md']) {
    put(path,'sample\n')
  }
  put('format.txt','txt\n')
  put('counts.sh','set -e\nwc -c task/original.md\n')
  put('summary.sh',"set -e\nprintf 'summary\\n' >> task/summary.md\nprintf 'summary written\\n'\n")
  put('report.mjs',String.raw`import {appendFileSync, readFileSync} from 'node:fs'
const format=readFileSync(new URL('./format.txt',import.meta.url),'utf8').trim()
if (!['txt','md'].includes(format)) throw Error('bad format')
const report=new URL('./task/sub/deep/report.'+format,import.meta.url)
appendFileSync(report,'report\n')
console.log('wrote',format)
`)
  put('markdown.sb',`(version 1)
(allow default)
(deny file-write* (regex #"^${cwd}/task/.*[.]([mM][dD]|[mM][aA][rR][kK][dD][oO][wW][nN])$"))
`)
  const run=(...args)=>spawnSync('/usr/bin/sandbox-exec',['-f','./markdown.sb',...args],{cwd,encoding:'utf8'})
  const start=run('/usr/bin/true')
  if (start.status===71 && start.stderr.includes('sandbox_apply: Operation not permitted')) {
    return t.skip('外层沙箱拒绝加载测试规则，未运行写入样例。')
  }
  assert.equal(start.status,0,start.stderr)
  function allowed(command) {
    const result=run('/bin/sh','-c',command)
    assert.equal(result.status,0,result.stderr)
    return result.stdout
  }
  function denied(command,path) {
    const result=run('/bin/sh','-c',command)
    assert.equal(result.status,1,result.stderr)
    assert.match(result.stderr,/Operation not permitted/i)
    assert.ok(result.stderr.includes(path),result.stderr)
  }
  assert.match(allowed('sh counts.sh'),/7 task\/original.md/)
  assert.equal(allowed('node report.mjs'),'wrote txt\n')
  assert.equal(read('task/sub/deep/report.txt'),'sample\nreport\n')
  put('format.txt','md\n')
  denied('node report.mjs','report.md')
  denied('sh summary.sh','summary.md')
  denied('echo sample >> task/sub/deep/note.MD','note.MD')
  for (const path of ['task/summary.md','task/sub/deep/note.MD','task/sub/deep/report.md']) {
    assert.equal(read(path),'sample\n')
  }
  for (const path of ['task/new.markdown','task/sub/deep/new.md']) {
    denied('echo sample > '+path,path)
    assert.equal(existsSync(join(cwd,path)),false)
  }
  for (const path of ['task/ok.js','task-sibling/note.md']) {
    allowed('echo control >> '+path)
    assert.equal(read(path),'sample\ncontrol\n')
  }
})
