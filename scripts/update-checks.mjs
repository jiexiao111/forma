import {execFileSync,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {reportContributions,reportImpact} from './inspect.mjs'

// Include untracked files and the documents used by the regression suite.
export function inputs(root) {
  const hash=createHash('sha256')
  const app=createHash('sha256').update(process.arch)
  const projects=new Set(['mac','service','web','bin','skills','scripts','tests','docs'])
  function visit(dir) {
    for (const entry of readdirSync(join(root,dir),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
      if (!dir && !projects.has(entry.name) && !entry.name.endsWith('.md')) continue
      if (entry.name==='node_modules' || entry.name==='.DS_Store') continue
      const path=join(dir,entry.name)
      if (entry.isDirectory()) visit(path)
      else {
        if (!entry.isFile()) throw Error('无法确认构建输入。'+path)
        const body=readFileSync(join(root,path))
        const header=JSON.stringify([path,body.length])
        hash.update(header).update(body)
        // Documentation, the queue and test-only code cannot change the installed app.
        if (/^(mac|service|web|bin|skills)\//.test(path) || ['scripts/build.sh','scripts/signing.mjs'].includes(path))
          app.update(header).update(body)
      }
    }
  }
  visit('')
  return {all:hash.digest('hex'),app:app.digest('hex')}
}

function isolation(root) {
  const output=execFileSync(process.execPath,['scripts/check-isolation.mjs','--json'],
    {cwd:root,encoding:'utf8',stdio:['ignore','pipe','inherit']})
  let report
  try { report=JSON.parse(output) }
  catch { throw Error('未收到有效的 Forma Test 验证结果。') }
  if (!Array.isArray(report?.trials) || report.trials.length!==3 ||
      !['测试管道退出','macOS 正常退出','菜单退出'].every(mode=>report.trials.includes(mode)) ||
      !Number.isSafeInteger(report.probes) || report.probes<3) {
    throw Error('Forma Test 隔离检查未完成，缺少退出验证或工作台探测结果。')
  }
  console.log('Forma Test 三轮隔离验证通过，原工作台探测成功 '+report.probes+' 次。')
}

function regression(root,label,files) {
  if (!files.length) throw Error(label+'没有找到测试。')
  console.log('正在运行'+label+'…')
  // Do not inherit an outer test runner or a filter that selects only some tests.
  const env={...process.env}
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_OPTIONS
  const result=spawnSync(process.execPath,['--test','--test-reporter=tap',...files],
    {cwd:root,env,encoding:'utf8',maxBuffer:16*1024*1024})
  const report=result.stdout ?? ''
  // Node exits successfully even when tests are skipped or marked TODO.
  const counts=Object.fromEntries([...report.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)]
    .map(([,key,value])=>[key,Number(value)]))
  if (result.error || result.status!==0 || !counts.tests || counts.tests!==counts.pass ||
      ['fail','cancelled','skipped','todo'].some(key=>counts[key]!==0)) {
    const problems=report.split('\n').filter(line=>/^\s*(?:not ok |ok .* # (?:SKIP|TODO)\b)/i.test(line))
    if (problems.length) console.error(problems.join('\n'))
    else if (report) console.error(report.slice(-1500))
    if (result.stderr) console.error(result.stderr)
    const command=files[0].startsWith('tests/ui/') ? 'npm --prefix tests/ui test' : 'node --test tests/*.test.mjs'
    throw Error(label+'未全部通过。'+(result.error?.message ?? '')+'查看详情请运行 '+command)
  }
  console.log(label+'通过 '+counts.pass+'/'+counts.tests)
}

export function runRegression(root,assertUnchanged=()=>{}) {
  const files=readdirSync(join(root,'tests')).filter(name=>name.endsWith('.test.mjs')).sort()
  regression(root,'服务与工程回归',files.map(name=>join('tests',name)))
  assertUnchanged()
  regression(root,'工作台界面回归',['tests/ui/workbench.mjs','tests/ui/reader.mjs'])
}

export class InputsChanged extends Error {}

// The caller validates the bundle signature and pinned identity first.
export async function reuseInstalled({migrate,appDigest,assertUnchanged},installedDigest,service,verify) {
  if (migrate || !installedDigest || installedDigest!==appDigest) return false
  const active=service()
  if (!active || await verify()!==active.pid) throw Error('无法确认当前正式版服务。')
  assertUnchanged()
  return true
}

export function validateCommand(args) {
  if (process.env.FORMA_HOME) throw Error('当前使用独立测试目录，已停止更新正式应用。')
  if (args.length>1 || (args.length && !['--check','--migrate-signing'].includes(args[0]))) {
    throw Error('用法 node scripts/update.mjs [--check | --migrate-signing]')
  }
}

export async function runUpdate(root,args,install,snapshot) {
  validateCommand(args)
  const initial=snapshot ?? inputs(root)
  function assertUnchanged() {
    if (inputs(root).all!==initial.all) throw new InputsChanged('验证期间源码、脚本、测试或文档发生变化。')
  }
  try {
    reportImpact(root)
    console.log('构建 Forma Test 并检查测试版与正式版是否隔离…')
    execFileSync(join(root,'scripts/build.sh'),['--test'],{cwd:root,stdio:'inherit'})
    isolation(root)
    assertUnchanged()
    runRegression(root,assertUnchanged)
  } finally {
    // A concurrent edit can also cause a failing test; never share that result.
    assertUnchanged()
  }
  if (args[0]==='--check') {
    console.log('全部验证通过。仅检查，未更新正式版。')
    return
  }
  console.log('全部验证通过，正在核对正式版。')
  const result=await install({migrate:args[0]==='--migrate-signing',assertUnchanged,appDigest:initial.app})
  reportContributions(root)
  return result
}
