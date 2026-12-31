// Deploy the local build without navigating, reloading or reading any draft.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { bundleSigners, checkTransition, readPin } from './signing.mjs'
import { reuseInstalled } from './update-checks.mjs'
import { queueUpdate } from './update-queue.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
const target='/Applications/Forma.app'
const built=join(root,'build/Forma.app')
const home=join(homedir(),'Library/Application Support/Forma')
const bundleId='com.github.jiexiao111.forma'
const run=(file,...args)=>execFileSync(file,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()

function metadata(name,missing) {
  try { return JSON.parse(readFileSync(join(home,name+'.json'),'utf8')) }
  catch (error) { if (error.code==='ENOENT') return missing; throw error }
}
function checkBundle(app) {
  if (!lstatSync(app).isDirectory() ||
      run('/usr/bin/plutil','-extract','CFBundleIdentifier','raw','-o','-',join(app,'Contents/Info.plist'))!==bundleId) {
    throw new Error('应用身份不符，已停止更新。')
  }
  run('/usr/bin/codesign','--verify','--deep','--strict',app)
}
function service() {
  const info=metadata('runtime')
  if (!Number.isSafeInteger(info?.pid) || info.pid<=1) return
  const ps=(pid,field)=>run('/bin/ps','-p',String(pid),'-o',field+'=')
  try {
    const parent=ps(info.pid,'ppid')
    if (ps(parent,'comm')===target+'/Contents/MacOS/Forma') return {...info,appPid:Number(parent)}
  } catch { /* The service may have exited between checks. */ }
}
async function quit() {
  const old=service()
  // A normal AppKit quit gives the menu time to close its child and socket.
  execFileSync('/usr/bin/xcrun',['swift','-'],{input:`
    import AppKit
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "${bundleId}")
    let expected: pid_t = ${old?.appPid ?? 0}
    guard apps.count <= 1, expected == 0 || apps.first?.processIdentifier == expected else {
      print("无法唯一确认正式版进程，已停止更新。")
      exit(1)
    }
    if let app = apps.first {
      guard app.bundleURL?.standardizedFileURL.path == "${target}",
            app.executableURL?.standardizedFileURL.path == "${target}/Contents/MacOS/Forma" else {
        print("正式版运行路径不符，已停止更新。")
        exit(1)
      }
      guard app.terminate() else { print("Forma 未能正常退出。"); exit(1) }
      let limit = Date().addingTimeInterval(12)
      while !app.isTerminated && Date() < limit {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
      }
      guard app.isTerminated else { print("Forma 退出超时。"); exit(1) }
    }
  `,stdio:['pipe','inherit','inherit']})
  if (old) {
    for (let i=0;i<50;i++) {
      try { process.kill(old.pid,0) }
      catch (error) { if (error.code==='ESRCH') return; throw error }
      await delay(100)
    }
    throw new Error('原服务仍在运行，已停止替换。')
  }
}

// Select a valid pre-update address. Only fetch static resources. Do not
// request state or the page root, both of which can reconnect a Codex chat.
function address() {
  const {port=43821,keys=[]}=metadata('workbench',{})
  const docs=metadata('library',[])
  const thread=process.env.CODEX_THREAD_ID
  const task=thread && docs.find(d=>d.ordinaryThreadId===thread || d.threadIds?.includes(thread))
  const entries=new Map(keys)
  const key=entries.get(task?.id) ?? entries.get(docs.find(d=>entries.has(d.id))?.id)
  if (!Number.isInteger(port) || port<1024 || port>65535 || (key!==undefined && !/^[\w-]{32}$/.test(key))) {
    throw new Error('无法核对原工作台地址。')
  }
  return {origin:'http://127.0.0.1:'+port,key}
}
async function verify({origin,key},previous,reference=built) {
  for (let i=0;i<100;i++) {
    await delay(150)
    const active=service()
    if (!active || active.pid===previous) continue
    if (active.origin!==origin) throw new Error('工作台端口发生变化。')
    for (const file of key ? ['app.js','bind.js','styles.css','workspace.js','editor.js','chatmarks.js','images.js','zoom.html','zoom.js','reader.html','reader.js','tables.js','tablemenu.js','tablewidths.js','tableorder.js','vendor.js','materials.js','materials.css','taskreview.js','reviewdiff.js'] : ['']) {
      const url=key ? origin+'/d/'+key+'/'+file : origin+'/'
      const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(2500)})
      if (res.status!==(key ? 200 : 404) || res.headers.get('cache-control')!=='no-store') {
        throw new Error('原工作台地址未响应或缓存策略异常。')
      }
      const body=Buffer.from(await res.arrayBuffer())
      if (key && !body.equals(readFileSync(join(reference,'Contents/Resources/web',file)))) {
        throw new Error('工作台仍在使用旧资源。')
      }
    }
    console.log('服务运行正常',active.pid,origin,key?'原地址的工作台资源与应用一致。':'尚无任务，已验证服务响应。')
    return active.pid
  }
  throw new Error('新版服务启动超时。')
}

function releaseDigest(app) {
  try { return readFileSync(join(app,'Contents/Resources/forma-inputs'),'utf8').trim() }
  catch (error) { if (error.code!=='ENOENT') throw error }
}

async function install(request) {
  const {migrate,assertUnchanged,appDigest}=request
  checkBundle(target)
  const pin=readPin(), previousSigners=bundleSigners(target)
  checkTransition(previousSigners,{app:pin,helper:pin},pin,migrate)
  if (await reuseInstalled(request,releaseDigest(target),service,()=>verify(address(),undefined,target))) {
    const message='正式版内容相同，已核对原服务，未重复安装或重启。'
    console.log(message)
    return message
  }
  function checkReplacement(path) {
    checkBundle(path)
    if (releaseDigest(path)!==appDigest) throw Error('待安装应用与通过验证的源码不一致。')
    checkTransition(previousSigners,bundleSigners(path),pin,migrate)
  }
  execFileSync(join(root,'scripts/build.sh'),{stdio:'inherit'})
  assertUnchanged()
  const dir=mkdtempSync('/private/tmp/forma-update-')
  const staged=join(dir,'Forma.app'), backup=join(dir,'Forma.previous')
  run('/usr/bin/ditto',built,staged)
  checkReplacement(staged)
  run('/usr/bin/diff','-qr',built,staged)
  const original=address(), previous=service()?.pid
  assertUnchanged()
  await quit()
  let installed=false
  try {
    renameSync(target,backup)
    console.log('旧版备份',backup)
    renameSync(staged,target)
    installed=true
    checkReplacement(target)
    run('/usr/bin/open','-g',target,'--args','--background')
    const pid=await verify(original,previous)
    return '已更新正式版并验证服务，进程号 '+pid+'。'
  } catch (error) {
    if (installed) {
      await quit()
      renameSync(target,join(dir,'Forma.failed'))
    }
    if (!existsSync(target)) renameSync(backup,target)
    run('/usr/bin/open','-g',target,'--args','--background')
    throw error
  }
}

queueUpdate(root,process.argv.slice(2),install).catch(error=>{
  console.error('验证或更新未完成。',error.message)
  process.exitCode=1
})
