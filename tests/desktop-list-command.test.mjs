import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {checkCommand} from '../scripts/desktop-list/command-hook.mjs'
import {prepareHook,setTrialBinding} from '../scripts/desktop-list/preload.mjs'

function fixture(t) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'forma-session-probe-')))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  mkdirSync(join(cwd,'task/sub'),{recursive:true})
  for (const path of ['task/原稿.md','task/sub/原 稿.MD','task/note.txt','outside.md']) {
    writeFileSync(join(cwd,path),'初稿\n')
  }
  return cwd
}

test('static writes to task Markdown require review, including both ends of a move',t=>{
  const cwd=fixture(t)
  for (const command of [
    'printf 新稿 > task/新稿.md', 'printf 改动 >> "task/sub/原 稿.MD"',
    "tee -a 'task/sub/原 稿.MD'", "sed -i '' 's/初稿/新稿/' task/原稿.md",
    'mv task/原稿.md task/note.txt', 'mv outside.md task/sub/新稿.markdown',
    'cp task/note.txt task/sub/新稿.md', "zsh -lc 'printf 改动 >> task/原稿.md'",
    'node report.mjs > task/新稿.md'
  ]) assert.equal(checkCommand(command,cwd),'review',command)
})

test('reads, ordinary output and explicit non-target writes keep normal approval',t=>{
  const cwd=fixture(t)
  for (const command of [
    "cat 'task/sub/原 稿.MD'", 'wc -c task/原稿.md', 'printf 正文', "printf '正文 > task/原稿.md'",
    'printf 新稿 > outside.md', 'printf 改动 >> task/note.txt', 'printf 新稿 > task/原稿.md.bak',
    'cp task/原稿.md task/note.txt'
  ]) assert.equal(checkCommand(command,cwd,true),'pass',command)
})

test('scripts and unsupported pipelines follow the opaque command policy',t=>{
  const cwd=fixture(t)
  for (const command of ['node report.mjs','printf 改动 | tee -a task/原稿.md']) {
    assert.equal(checkCommand(command,cwd),'opaque-pass',command)
    assert.equal(checkCommand(command,cwd,true),'opaque-deny',command)
  }
})

test('identical invocation writes different formats, exposing both command-only tradeoffs',t=>{
  const cwd=fixture(t)
  const script=join(cwd,'report.mjs'),format=join(cwd,'format.txt')
  writeFileSync(script,`
    import {appendFileSync,readFileSync} from 'node:fs'
    const format=readFileSync('format.txt','utf8')
    if (!['md','txt'].includes(format)) throw Error()
    appendFileSync('task/sub/report.'+format,'report')
  `)
  for (const ext of ['txt','md']) {
    writeFileSync(format,ext)
    const report=join(cwd,'task/sub/report.'+ext)
    writeFileSync(report,'sample')
    assert.equal(checkCommand('node report.mjs',cwd,true),'opaque-deny')
    assert.equal(checkCommand('node report.mjs',cwd,false),'opaque-pass')
    assert.equal(readFileSync(report,'utf8'),'sample')
    // Only the test driver runs this local fixture. The hook never runs it.
    execFileSync(process.execPath,['report.mjs'],{cwd,env:{}})
    assert.equal(readFileSync(report,'utf8'),'samplereport')
  }
})

test('the preloaded Node command applies the binding and logs verdicts without command text',t=>{
  const cwd=fixture(t),dir=join(cwd,'.codex'),sourcePath=join(dir,'hooks.json')
  const thread='11111111-2222-4333-8444-555555555555'
  mkdirSync(dir)
  prepareHook(cwd,{shell:true})
  const [{matcher,hooks:[{command}]}]=JSON.parse(readFileSync(sourcePath,'utf8')).hooks.PreToolUse
  assert.match('Bash',new RegExp(matcher))
  assert.match('apply_patch',new RegExp(matcher))
  const script=join(dir,'command-hook.mjs')
  assert.equal(command,process.execPath+' '+script)
  const hook={sourcePath,command,matcher,enabled:true,trustStatus:'trusted',eventName:'preToolUse',
    handlerType:'command',async:false}
  const bind=(enabled,strict=false)=>setTrialBinding({cwd,hooks:[hook],errors:[]},thread,enabled,{shell:true,strict})
  const run=(turn_id,command,extra={})=>{
    const input={cwd,turn_id,hook_event_name:'PreToolUse',session_id:thread,tool_name:'Bash',tool_input:{command},...extra}
    return JSON.parse(execFileSync(process.execPath,[script],{cwd,env:{},input:JSON.stringify(input)}))
  }
  const edit='printf 私密正文 >> task/原稿.md'
  bind(false)
  assert.deepEqual(run('one',edit),{})
  bind(true)
  assert.deepEqual(run('other',edit,{session_id:'other'}),{})
  assert.equal(run('two',edit).hookSpecificOutput.permissionDecision,'deny')
  assert.deepEqual(run('three','cat task/原稿.md'),{})
  assert.deepEqual(run('four','node report.mjs'),{})
  bind(true,true)
  assert.equal(run('five','node report.mjs').hookSpecificOutput.permissionDecision,'deny')
  const patch='*** Begin Patch\n*** Add File: task/新稿.md\n+私密正文\n*** End Patch'
  assert.equal(run('six',patch,{tool_name:'apply_patch'}).hookSpecificOutput.permissionDecision,'deny')
  const lines=readFileSync(join(dir,'trial-events.jsonl'),'utf8').trim().split('\n')
  assert.deepEqual(lines.map(line=>JSON.parse(line)),[
    {turn:'one',tool:'Bash',result:'inactive'},{turn:'two',tool:'Bash',result:'review'},
    {turn:'three',tool:'Bash',result:'pass'},{turn:'four',tool:'Bash',result:'opaque-pass'},
    {turn:'five',tool:'Bash',result:'opaque-deny'},{turn:'six',tool:'apply_patch',result:'review'}
  ])
})
