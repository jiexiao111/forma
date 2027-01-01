import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {runRegression,runUpdate} from '../scripts/update-checks.mjs'

// Exercise real child exit codes and Node test reports. No production installer,
// application, signature, document or workbench address is used in this fixture.
function fixture(t) {
  // Fake installations and expected failures should not look like real CLI actions.
  t.mock.method(console,'log',()=>{})
  t.mock.method(console,'error',()=>{})
  const root=mkdtempSync(join(tmpdir(),'forma-update-checks-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for (const dir of ['mac','service','web','bin','skills','scripts','tests/ui','docs'])
    mkdirSync(join(root,dir),{recursive:true})
  const put=(file,text)=>writeFileSync(join(root,file),text,{mode:0o700})
  const step=name=>"import {appendFileSync} from 'node:fs'; appendFileSync('steps','"+name+"\\n')\n"
  const pass="import test from 'node:test'; test('example',()=>{})"
  put('steps','')
  put('scripts/build.sh','#!/bin/sh\n[ "$1" = --test ] || exit 2\necho build >>steps\n')
  const report="console.log(JSON.stringify({trials:['测试管道退出','macOS 正常退出','菜单退出'],probes:10}))"
  put('scripts/check-isolation.mjs',step('isolation')+report)
  put('tests/example.test.mjs',step('service')+pass)
  put('tests/ui/workbench.mjs',pass)
  put('tests/ui/reader.mjs',step('ui')+pass)
  const installs=[]
  return {put,root,installs,report,steps:()=>readFileSync(join(root,'steps'),'utf8').trim().split('\n'),
    run:(args=[],install=({migrate})=>installs.push(migrate))=>runUpdate(root,args,install)}
}

test('standalone delivery runs all service and UI tests without building or installing',t=>{
  const f=fixture(t)
  runRegression(f.root)
  assert.deepEqual(f.steps(),['service','ui'])
  assert(console.log.mock.calls.some(c=>c.arguments[0]==='工作台界面回归通过 2/2'))
  const skip="import test from 'node:test';test.skip('unavailable',()=>{})"
  f.put('tests/ui/workbench.mjs',skip)
  assert.throws(()=>runRegression(f.root),/工作台界面回归未全部通过/)
  f.put('tests/another.test.mjs',skip)
  assert.throws(()=>runRegression(f.root),/服务与工程回归未全部通过/)
  assert.deepEqual(f.steps(),['service','ui','service','ui','service'])
})

test('update verifies freshly on each run, including signing migration, and check never installs',async t=>{
  const f=fixture(t)
  await f.run(['--check'])
  assert.deepEqual(f.installs,[])
  await f.run()
  await f.run(['--migrate-signing'])
  assert.deepEqual(f.installs,[false,true])
  assert.deepEqual(f.steps(),Array(3).fill(['build','isolation','service','ui']).flat())
  await assert.rejects(f.run(['--skip-tests']),/用法/)
  await assert.rejects(f.run(['--check','--migrate-signing']),/用法/)
})

test('a failed build or isolation check stops before regression and installation',async t=>{
  const f=fixture(t)
  f.put('scripts/check-isolation.mjs','process.exit(1)')
  await assert.rejects(f.run(['--migrate-signing']),/check-isolation/)
  f.put('scripts/build.sh','#!/bin/sh\nexit 1\n')
  await assert.rejects(f.run(),/build.sh/)
  assert.deepEqual(f.steps(),['build'])
  assert.deepEqual(f.installs,[])
})

test('zero exit without all isolation results cannot authorize installation',async t=>{
  const f=fixture(t)
  f.put('scripts/check-isolation.mjs','process.exit(0)')
  await assert.rejects(f.run(),/未收到有效/)
  for (const partial of [f.report.replace('菜单退出','测试管道退出'),f.report.replace('probes:10','probes:0')]) {
    f.put('scripts/check-isolation.mjs',partial)
    await assert.rejects(f.run(),/隔离检查未完成/)
  }
  assert.deepEqual(f.installs,[])
})

test('failed service, skipped UI and missing regression suites all block installation',async t=>{
  const f=fixture(t)
  f.put('tests/broken.test.mjs',"import test from 'node:test';test('failure',()=>{throw Error('expected')})")
  await assert.rejects(f.run(),/服务与工程回归未全部通过/)
  assert.deepEqual(f.steps(),['build','isolation','service'])
  rmSync(join(f.root,'tests/broken.test.mjs'))
  f.put('tests/ui/workbench.mjs',"import test from 'node:test';test.skip('unavailable',()=>{})")
  await assert.rejects(f.run(),/工作台界面回归未全部通过/)
  rmSync(join(f.root,'tests/example.test.mjs'))
  await assert.rejects(f.run(),/没有找到测试/)
  assert.deepEqual(f.installs,[])
})

test('changing sources during validation or while building the release invalidates the run',async t=>{
  const f=fixture(t)
  f.put('scripts/check-isolation.mjs',"import {writeFileSync} from 'node:fs'; writeFileSync('web/app.js','changed');"+f.report)
  await assert.rejects(f.run(),/发生变化/)
  assert.deepEqual(f.installs,[])
  await assert.rejects(f.run([],({assertUnchanged})=>{
    f.put('mac/Forma.swift','changed again')
    assertUnchanged()
  }),/发生变化/)
  await assert.rejects(f.run([],({assertUnchanged})=>{
    f.put('docs/guide.md','moved')
    assertUnchanged()
  }),/发生变化/)
})

test('successful delivery reports the contribution index only after installation, never on check-only or failed runs',async t=>{
  const f=fixture(t)
  mkdirSync(join(f.root,'docs/collaboration'))
  const {contributionHeader,contributionPath}=await import('../service/contribution-index.mjs')
  const report=()=>console.log.mock.calls.filter(c=>String(c.arguments[0]).includes('技术贡献 ·'))
  await f.run(['--check'])
  assert.equal(report().length,0)
  const publish=()=>f.put(contributionPath,contributionHeader+'\n| 自动核对 | [决策](SPEC%20复核.md "spec") | [验证](../engineering/验收.md "check") | 自动 |\n')
  await assert.rejects(f.run([],()=>{publish();throw Error('安装失败')}),/安装失败/)
  assert.equal(report().length,0)
  await f.run([],async()=>{assert.equal(report().length,0)})
  assert.equal(report().length,1)
})
