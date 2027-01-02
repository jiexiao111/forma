// macOS integration check. The release is observed, never controlled.
import assert from 'node:assert/strict'
import {execFile,execFileSync,spawn} from 'node:child_process'
import {existsSync,readFileSync,realpathSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import {join,dirname,basename} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as wait} from 'node:timers/promises'

const release=join(homedir(),'Library/Application Support/Forma')
const json=process.argv.includes('--json')
const trials=[]
const bundle=fileURLToPath(new URL('../build/Forma Test.app',import.meta.url))
const executable=join(bundle,'Contents/MacOS/Forma Test')
const read=(root,name)=>JSON.parse(readFileSync(join(root,name+'.json'),'utf8'))
const ps=(pid,field)=>execFileSync('/bin/ps',['-p',String(pid),'-o',field+'='],{encoding:'utf8'}).trim()
const request=(url,options)=>fetch(url,{redirect:'error',signal:AbortSignal.timeout(2500),...options})
async function until(check) {
  for(let i=0;i<120;i++) {
    if(check()) return
    await wait(100)
  }
  throw new Error('等待测试版超时')
}

assert(existsSync(join(release,'runtime.json')),'请先启动已安装的 Forma，保留原工作台运行后再验证。')
const live=read(release,'runtime')
const parent=ps(live.pid,'ppid')
assert.equal(ps(parent,'comm'),'/Applications/Forma.app/Contents/MacOS/Forma')
assert.equal(live.origin,'http://127.0.0.1:43821')
assert(existsSync(join(release,'workbench.json')),'需要已有正式工作台地址才能验证双实例隔离。')
const {keys}=read(release,'workbench')
const key=(keys.find(([id])=>id.startsWith('board:') || id.startsWith('session:')) ?? keys[0])?.[1]
assert.match(key,/^[\w-]{32}$/, '请保留已打开的正式工作台')
const js=readFileSync('/Applications/Forma.app/Contents/Resources/web/app.js')
const defaults=['default-project.json','default-session-mode.json','workbench.json','library.json']
const snapshot=()=>defaults.map(name=>{
  const path=join(release,name)
  return existsSync(path) ? readFileSync(path) : null
})
const original=snapshot()
let count=0
async function probe() {
  const current=read(release,'runtime')
  assert(current.pid===live.pid && current.origin===live.origin && current.agent===live.agent,'正式服务发生变化')
  const result=await request(live.origin+'/d/'+key+'/app.js')
  assert(result.ok && js.equals(Buffer.from(await result.arrayBuffer())),'原工作台资源不匹配')
  count++
}

async function trial(quitMode) {
  const background=quitMode==='测试管道退出'
  const app=spawn(executable,background ? ['--test-control','--background'] : ['--test-control'],{stdio:['pipe','pipe','inherit']})
  let output=''
  app.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk})
  let home,port,servicePid
  try {
    await until(()=>output.includes('\n') || app.exitCode!==null)
    home=output.split('\n')[0]
    assert.equal(dirname(home),realpathSync(tmpdir()))
    assert.match(basename(home),/^forma-test-[a-f0-9-]{36}$/i)
    await until(()=>existsSync(join(home,'runtime.json')))
    const test=read(home,'runtime')
    servicePid=test.pid
    assert.equal(ps(test.pid,'ppid'),String(app.pid))
    assert(test.pid!==live.pid && !test.agent)
    assert.match(test.origin,/^http:\/\/127\.0\.0\.1:\d+$/)
    assert.notEqual(test.origin,live.origin)
    port=new URL(test.origin).port
    const {version,records,workbenches}=read(home,'library')
    assert.equal(version,2)
    assert.deepEqual(workbenches,[])
    const [sample,...others]=records
    assert(!others.length && sample.path===join(home,'Drafts/测试文档/测试文档.md'))
    // Service readiness can precede the window appearing in the accessibility tree.
    await promisify(execFile)('/usr/bin/osascript',['-e',`
      tell application "System Events"
        repeat 30 times
          if exists (first process whose unix id is ${app.pid}) then exit repeat
          delay 0.1
        end repeat
        -- Keep the PID predicate in the reference, including when two builds share a name.
        set testApp to a reference to (first application process whose unix id is ${app.pid})
        if unix id of testApp is not ${app.pid} then error "wrong test process"
        if bundle identifier of testApp is not "com.github.jiexiao111.forma.test" then error "unexpected test identity"
        tell testApp
          ${background ? `
          -- Activate the existing process without a Dock reopen or global keystrokes.
          if (count windows) is not 0 then error "unexpected background window"
          set frontmost to true
          repeat 40 times
            if frontmost and (count windows) is 1 then
              if (value of attribute "AXFocusedWindow") is not missing value then exit repeat
            end if
            delay 0.1
          end repeat
          if not frontmost or (count windows) is not 1 then error "activation did not open one window"
          if (value of attribute "AXFocusedWindow") is missing value then error "missing keyboard focus"
          ` : ''}
          repeat 60 times
            if exists (outline 1 of scroll area 1 of splitter group 1 of window "Forma Test · 退出后清空") then
              set tree to a reference to outline 1 of scroll area 1 of splitter group 1 of window "Forma Test · 退出后清空"
              if (count rows of tree) is 2 then exit repeat
            end if
            delay 0.1
          end repeat
          if not (exists window "Forma Test · 退出后清空") then error "missing test window"
          set tree to a reference to outline 1 of scroll area 1 of splitter group 1 of window "Forma Test · 退出后清空"
          if (count rows of tree) is not 2 then error "unexpected file tree"
          if (get value of static texts of UI element 1 of row 2 of tree) does not contain "测试文档.md" then error "wrong fixture"
          if unix id of testApp is not ${app.pid} then error "test process changed"
          set selected of row 2 of tree to true
        end tell
      end tell`],{timeout:15000})
    const address=()=>new Map(read(home,'workbench').keys).get('file:'+sample.id)
    await until(()=>address())
    const token=address()
    assert(/^[\w-]{32}$/.test(token) && !keys.some(([,k])=>k===token))
    const base=test.origin+'/d/'+token+'/'
    const state=await (await request(base+'state')).json()
    assert(state.id===sample.id && state.local && state.text.startsWith('# Forma Test'))
    const text=state.text+'\n独立测试完成。\n'
    const saved=await request(base+'save',{method:'POST',headers:{origin:test.origin,'content-type':'application/json'},
      body:JSON.stringify({documentId:state.id,version:state.version,text})})
    assert(saved.ok && readFileSync(sample.path,'utf8')===text,'测试文档保存失败')
    assert.equal((await request(live.origin+'/d/'+token+'/app.js')).status,404)
    await wait(1800)
    await probe()
    if(quitMode==='菜单退出') {
      // Never fall back to a global shortcut or a partial match on the title.
      await promisify(execFile)('/usr/bin/osascript',['-e',`
        tell application "System Events"
          set testApp to a reference to (first application process whose unix id is ${app.pid})
          if unix id of testApp is not ${app.pid} then error "wrong test process"
          if bundle identifier of testApp is not "com.github.jiexiao111.forma.test" then error "unexpected test identity"
          tell testApp
            if not (exists window "Forma Test · 退出后清空") then error "wrong test window"
            set target to a reference to menu item "退出 Forma Test" of menu 1 of menu bar item "Forma Test" of menu bar 1
            if name of target is not "退出 Forma Test" then error "wrong quit item"
            if unix id of testApp is not ${app.pid} then error "test process changed"
            perform action "AXPress" of target
          end tell
        end tell`],{timeout:10000})
      await until(()=>app.exitCode!==null || app.signalCode!==null)
    } else if(quitMode==='macOS 正常退出') {
      // Exercise a normal macOS quit without sending keys to the frontmost app.
      await promisify(execFile)('/usr/bin/xcrun',['swift','-e',`
        import AppKit
        guard let expected = ProcessInfo.processInfo.environment["TEST_EXECUTABLE"],
              let app = NSRunningApplication(processIdentifier: ${app.pid}),
              app.bundleIdentifier == "com.github.jiexiao111.forma.test",
              app.executableURL?.standardizedFileURL.path == URL(fileURLWithPath: expected).standardizedFileURL.path,
              app.terminate() else { exit(1) }
      `],{env:{...process.env,TEST_EXECUTABLE:executable},timeout:15000})
      await until(()=>app.exitCode!==null || app.signalCode!==null)
    }
  } finally {
    app.stdin.end()
    await until(()=>app.exitCode!==null || app.signalCode!==null)
    assert.equal(app.exitCode,0)
    if(servicePid) assert.throws(()=>process.kill(servicePid,0),{code:'ESRCH'},'测试服务未退出')
    if(home) assert(!existsSync(home),'临时测试目录未清理')
  }
  await probe()
  assert.equal(ps(live.pid,'ppid'),parent)
  const after=snapshot()
  assert(original.every((before,i)=>before===null ? after[i]===null : before.equals(after[i])),
    '正式版配置或文档索引有变化，请在空闲时复核')
  trials.push(quitMode)
  if(!json) console.log(quitMode,'测试端口',port,'临时文档已清理，正式版进程、配置和索引未变')
}

await probe()
let done=false
const checking=(async()=>{
  while(!done) { await wait(100); await probe() }
})().catch(error=>error)
try {
  await trial('测试管道退出')
  await trial('macOS 正常退出')
  await trial('菜单退出')
} finally {
  done=true
  const failed=await checking
  if(failed) throw failed
}
if(json) console.log(JSON.stringify({trials,probes:count}))
else console.log('正式版应用 PID',parent,'服务 PID',live.pid,'原工作台资源探测',count,'次全部通过')
