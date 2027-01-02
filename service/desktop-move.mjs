import { randomUUID } from 'node:crypto'
import { Failure } from './failure.mjs'

// This exchange runs only on the menu app's private stdio connection.
// No browser request can provide a project name, reply token or outcome.
export class DesktopMoves {
  #pending
  constructor(notify,timeout=135_000) {
    this.notify=notify
    this.timeout=timeout
  }

  request(details) {
    if (this.#pending) throw new Failure('请先完成上一次工程切换。',409)
    const token=randomUUID()
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>this.finish({token,result:'timeout'}),this.timeout)
      this.#pending={token,resolve,reject,timer}
      try { this.notify({event:'moveConversation',conversation:{...details,token}}) }
      catch { this.finish({token,result:'failed'}) }
    })
  }

  finish({token,result}) {
    const pending=this.#pending
    if (!pending || pending.token!==token) return
    clearTimeout(pending.timer)
    this.#pending=undefined
    if (result==='confirmed') return pending.resolve(true)
    if (result==='cancelled') return pending.resolve(false)
    const errors={
      permission:'请在「系统设置 → 隐私与安全性 → 辅助功能」中允许 Forma，然后重新选择文件夹。',
      inactive:'请在 Codex 中选中关联的会话，展开左侧栏，并保持当前工作台在右侧打开后重试。',
      ambiguous:'无法唯一识别目标工程，请检查 Codex 工程名称及侧栏。',
      timeout:'等待 Codex 确认超时，请先核对会话所在的工程。'
    }
    pending.reject(new Failure(Object.hasOwn(errors,result) ? errors[result] :
      '无法确认会话已移到目标工程，请在 Codex 侧栏核对。',409))
  }
}

// A desktop project change takes effect before the first turn in its new
// directory. Keep the check separate from normal suggestion collection.
export function checkDirectory(app,view,session,now) {
  const pending=session.desktop.pending
  const previous=view.directoryCheck
  if (previous?.pending===pending && (previous.running || previous.next>now)) return
  const check=view.directoryCheck={pending,running:true,next:now+2000,
    warning:previous?.pending===pending ? previous.warning : undefined}
  const current=()=>session.desktop?.pending===pending && view.directoryCheck===check &&
    view.task.data.current===session.id && !view.connecting
  app.bridge.directoryStatus(session,view.task.directoryFor(session)).then(status=>{
    if (!current()) return
    if (status==='verified') {
      delete session.desktop.pending
      try { view.task.persist() }
      catch (error) { session.desktop.pending=pending; throw error }
      delete view.directoryCheck
      return
    }
    if (status==='mismatch') {
      check.warning='Codex 的工作目录与目标工程不一致，请在继续协作前核对会话所在的工程。'
    } else delete check.warning
  }).catch(()=>{
    if (current()) {
      check.next=Date.now()+10000
      check.warning='暂时无法核验 Codex 工作目录，Forma 会自动重试。'
    }
  }).finally(()=>{ check.running=false })
}
