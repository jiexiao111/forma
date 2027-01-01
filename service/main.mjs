import path from 'node:path'
import fs from 'node:fs'
import { createInterface } from 'node:readline'
import { home, defaultPort, enableAgent, options } from './profile.mjs'
import { DesktopMoves } from './desktop-move.mjs'
import { ProjectChoices } from './project-choice.mjs'
import { SidebarChecks } from './sidebar-session.mjs'
import { Workbench } from './workbench.mjs'
import { atomicWrite } from './library.mjs'
import { serve, describe } from './http.mjs'
import { serveAgent } from './agent.mjs'

process.umask(0o077)
const notify=event=>process.stdout.write(JSON.stringify(event)+'\n')
const moves=new DesktopMoves(notify)
const sidebar=new SidebarChecks(notify)
const choices=new ProjectChoices(notify)
let app,server
try {
  app=new Workbench({home,notify,onVisible,chooseProject:choice=>choices.request(choice),...options(moves,sidebar)})
  server=await serve(app,defaultPort)
} catch (error) {
  const message=error.code==='EADDRINUSE'
    ? '工作台端口 '+(app.addresses.port ?? defaultPort)+' 已被占用。请释放端口后，在 Forma 菜单中选择「重新启动服务」。'
    : describe(error)
  await new Promise(resolve=>process.stdout.write(JSON.stringify({event:'startupError',message})+'\n',resolve))
  process.exit(1)
}
const agent=enableAgent ? await serveAgent(app,home) : null
const runtime=path.join(home,'runtime.json')
function status(result) {
  const data={pid:process.pid,origin:app.origin,agent:agent?.address()}
  // Supply the current isolated smoke-test URL only for explicit test profiles.
  if (process.env.FORMA_HOME && result?.browserUrl) Object.assign(data,{browserUrl:result.browserUrl,docId:result.docId,url:result.url})
  atomicWrite(runtime,JSON.stringify(data))
}
function onVisible(docId) {
  if (!process.env.FORMA_HOME) return
  const active=JSON.parse(fs.readFileSync(runtime,'utf8'))
  if (active.docId===docId) atomicWrite(runtime,JSON.stringify({...active,visible:true}))
}
let closing=false
async function stop() {
  if (closing) return
  closing=true
  agent?.close()
  server.close()
  server.closeAllConnections()
  try { if (JSON.parse(fs.readFileSync(runtime,'utf8')).pid===process.pid) fs.unlinkSync(runtime) } catch {}
  await app.close()
  process.exit(0)
}
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,stop)
process.stdout.on('error',stop)
const input=createInterface({input:process.stdin})
status()
notify({event:'ready',...app.list()})
async function reply(cmd) {
  try {
    const result=await app.command(cmd)
    if (result.browserUrl) status(result)
    notify({id:cmd.id,ok:true,...result})
  } catch(e) { notify({id:cmd?.id,ok:false,error:describe(e)}) }
}
// Keep mutating commands serialized while allowing the native picker to
// reply on this same pipe, even with other requests queued ahead of it.
let queue=Promise.resolve(), quit
for await (const line of input) {
  let cmd
  try { cmd=JSON.parse(line) }
  catch { notify({ok:false,error:'菜单请求无效。'}); continue }
  if (cmd?.action==='quit') { quit=cmd; break }
  // Keep reading the private pipe while Codex is waiting for user consent.
  if (cmd?.action==='projectResult') { choices.finish(cmd); continue }
  if (cmd?.action==='conversationResult') { moves.finish(cmd); continue }
  if (cmd?.action==='sidebarResult') { sidebar.finish(cmd); continue }
  if (cmd?.action==='codexActivated') { app.foregroundEpoch++; continue }
  // Files may need a sidebarResult on this same pipe before it can launch.
  const filesCheck=cmd?.action==='manageFile' && (cmd.file?.operation==='sessions' || cmd.file?.operation==='preview' ||
    cmd.file?.operation==='launch' && cmd.file.choice==='recent')
  if (cmd?.action==='projects' || cmd?.action==='allFiles' || filesCheck ||
      cmd?.action==='resolveFolder' && cmd.decision?.choice==='rebind') void reply(cmd)
  else queue=queue.then(()=>reply(cmd))
}
choices.close()
await queue
if (quit) notify({id:quit.id,ok:true})
await stop()
