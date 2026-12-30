import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {inputs,InputsChanged,runUpdate,validateCommand} from './update-checks.mjs'

// Each caller owns a ticket. The front caller performs the work in its own
// checkout; nobody executes paths or commands supplied by another process.
function publish(path,ticket) {
  const temp=path+'.'+randomUUID()+'.tmp'
  writeFileSync(temp,JSON.stringify(ticket),{mode:0o600,flag:'wx'})
  renameSync(temp,path)
}

function pending(dir) {
  const list=[]
  for (const name of readdirSync(dir).filter(name=>name.endsWith('.json')).sort()) {
    const file=join(dir,name)
    try {
      const ticket=JSON.parse(readFileSync(file,'utf8'))
      if (!Number.isSafeInteger(ticket.pid) || ticket.pid<=1) throw Error('无效的更新队列记录。')
      process.kill(ticket.pid,0)
      if (!ticket.result) list.push({file,ticket})
    } catch (error) {
      if (error.code==='ESRCH') rmSync(file,{force:true})
      else if (error.code!=='ENOENT') throw error
    }
  }
  return list
}

function takeLock(path) {
  // Retain the original macOS lock so older update commands cannot run alongside us.
  const result=spawnSync('/usr/bin/shlock',['-p',String(process.pid),'-f',path],{encoding:'utf8'})
  if (result.error) throw result.error
  if (result.status===0) return true
  if (result.status!==1 || result.stderr) throw Error('更新锁不可用。'+result.stderr)
  return false
}

async function serveQueue(root,args,install,dir,group) {
  // Debounce bursts of saves. Only a changed snapshot may retry automatically.
  for (;;) {
    const snapshot=inputs(root)
    await wait(500)
    if (inputs(root).all!==snapshot.all) continue
    let result
    try {
      const message=await runUpdate(root,args,install,snapshot)
      result={snapshot:snapshot.all,message:message || '验证通过，未安装。'}
    } catch (error) {
      if (error instanceof InputsChanged) {
        console.log('项目有新改动，放弃本轮结果，重新验证最新内容。')
        continue
      }
      result={snapshot:snapshot.all,error:error.message || '更新失败。'}
    }
    // Include callers that arrived during a synchronous build or test run.
    for (const {file,ticket} of pending(dir)) {
      if (ticket.group===group) publish(file,{...ticket,result})
    }
    if (result.error) throw Error(result.error)
    return
  }
}

export async function queueUpdate(root,args,install,base=tmpdir()) {
  validateCommand(args)
  const dir=join(base,'com.github.jiexiao111.forma.update-queue')
  const lock=join(base,'com.github.jiexiao111.forma.update.lock')
  mkdirSync(dir,{recursive:true,mode:0o700})
  const group=createHash('sha256').update(JSON.stringify([realpathSync(root),args,process.execPath,process.version])).digest('hex')
  const file=join(dir,Date.now()+'-'+randomUUID()+'.json')
  const ticket={pid:process.pid,group}
  publish(file,ticket)
  let announced=false
  try {
    for (;;) {
      const {result}=JSON.parse(readFileSync(file,'utf8'))
      if (result) {
        if (inputs(root).all===result.snapshot) {
          if (result.error) throw Error('合并的请求未通过。'+result.error)
          console.log('已合并重复请求。'+result.message)
          return
        }
        // This request may have arrived after the previous install was staged.
        publish(file,ticket)
        continue
      }
      if (pending(dir)[0]?.file===file && takeLock(lock)) {
        try {
          // The previous owner could have published our result just before unlock.
          if (pending(dir)[0]?.file===file) return await serveQueue(root,args,install,dir,group)
        } finally { rmSync(lock,{force:true}) }
      }
      if (!announced) console.log('已有验证或更新在运行，已排队等待。')
      announced=true
      await wait(250)
    }
  } finally { rmSync(file,{force:true}) }
}
