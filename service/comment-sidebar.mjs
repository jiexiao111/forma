import { randomUUID } from 'node:crypto'
import { Failure } from './failure.mjs'

// A visible poll is only a hint. Ask the pinned sidebar to acknowledge this
// particular send after it has displayed the right document and connection.
const waiting=new WeakMap()

export function commentProbe(view,key) {
  const wait=waiting.get(view.doc)
  if (wait?.key===key && wait.view===view) return wait.probe
}

export function commentReady(view,key,page,body) {
  const wait=waiting.get(view.doc)
  if (wait && wait.view===view && wait.key===key && page.pinned &&
      page.threadId===body.currentId && body.documentId===view.doc.id &&
      body.probe===wait.probe && view.connectionFor(page.threadId).status==='connected') {
    wait.ready()
  }
  return {ok:true}
}

// Codex can keep polling several sidebars as visible. Only ask about the
// already bound URL, never use a window selection to pick a recipient.
async function displayed(app,view,parent) {
  if (!app.detectSession) return
  const result=await app.detectSession({fileLaunch:true,url:view.urlFor(parent),
    choices:[{id:parent,title:''}]})
  if (result?.reason==='permission' || result?.reason==='unavailable') return
  return result?.threadId===parent
}

export async function waitForSidebar(app,view,key,parent,verify,reveal=false) {
  const {doc}=view
  const {promise,resolve,reject}=Promise.withResolvers()
  const wait={view,key,probe:randomUUID(),ready}
  waiting.set(doc,wait)
  const failure=()=>new Failure('绑定会话的侧栏尚未就绪。评论已保留，请检查 Codex 后重试。',409)
  const timeout=setTimeout(()=>reject(failure()),app.timeout)
  let launch, opened=false, checking=false
  function open() {
    try {
      verify()
      const url=app.link(view,parent)
      if (!url || !app.notify) throw failure()
      opened=true
      wait.probe=randomUUID()
      app.notify({event:'openWorkbench',url,browserUrl:view.urlFor(parent),docId:doc.id})
    } catch (error) { reject(error) }
  }
  async function ready() {
    if (checking) return
    checking=true
    clearTimeout(launch)
    try {
      const shown=await displayed(app,view,parent)
      if (waiting.get(doc)!==wait) return
      // A different chat need not have a Forma page at all. Without
      // Accessibility access, reveal the fixed tab once and require a new
      // acknowledgement, even if only the bound page is polling.
      if (shown===false || (shown===undefined && !opened)) {
        if (!opened) open()
        return
      }
      resolve()
    } catch { reject(failure()) }
    finally { checking=false }
  }
  try {
    // Give a recently visible tab one poll interval before asking macOS to
    // reveal it. A stale timestamp, a browser or a different tab cannot send.
    if (!reveal && Date.now()-view.seenPages.get(parent)<5000) {
      launch=setTimeout(open,Math.min(1800,app.timeout/2))
    } else open()
    await promise
    verify()
  } finally {
    clearTimeout(timeout)
    clearTimeout(launch)
    waiting.delete(doc)
  }
}

// The native side chat replaces the workbench tab. Waiting for a visible
// Forma page afterwards would deadlock a successful switch.
export async function showSideChat(app,view,binding,side,verify) {
  const parent=binding.id, url=view.urlFor(parent)
  const [label]=await app.bridge.sessionLabels([binding])
  const parentTitle=label?.title || ''
  if (!parentTitle) throw new Failure('无法确认主聊的名称。评论已保留。',409)
  const choice=side ?? {id:parent,title:parentTitle}
  const request={fileLaunch:true,url,choices:[choice],sideChat:{parent,parentTitle,create:!side}}
  verify()
  const check=()=>app.detectSession?.(request)
  let result=await check()
  if (result?.reason==='panel') {
    // Reveal the fixed parent address only when its window isn't showing.
    // The following check must still see the selected native side chat.
    await waitForSidebar(app,view,view.keyFor(parent),parent,verify,true)
    result=await check()
  }
  if (result?.threadId!==choice.id) {
    throw new Failure(result?.reason==='permission'
      ? '请在系统设置的辅助功能中允许 Forma 打开侧聊。评论已保留。'
      : '无法确认目标侧聊已就绪。请检查 Codex 窗口。评论已保留。',409)
  }
}
