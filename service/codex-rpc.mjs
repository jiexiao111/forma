import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export function codexPath() {
  const candidates = []
  for (const root of ['/Applications', join(homedir(), 'Applications')]) {
    for (const app of ['ChatGPT', 'Codex']) {
      const resources = join(root, app + '.app', 'Contents', 'Resources')
      candidates.push(join(resources, 'codex-cli/CodexCLI.app/Contents/MacOS/codex'), join(resources, 'codex'))
    }
  }
  candidates.push('/opt/homebrew/bin/codex', '/usr/local/bin/codex', join(homedir(), '.local/bin/codex'))
  for (const path of candidates) {
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch { /* Check the next installation. */ }
  }
  return 'codex'
}

const interrupted = () => Object.assign(new Error('Codex 连接已断开。'), {code:'CODEX_UNAVAILABLE'})

function rpcError(error) {
  // Never leak the transcript, process environment, or raw protocol errors to the browser.
  const message = error?.message ?? ''
  if (/thread (?:[^ ]+ )?(?:has been |was )deleted\b/i.test(message)) {
    return Object.assign(new Error('原会话已删除。'), { code: 'DELETED' })
  }
  if (/active writer/i.test(message)) {
    return Object.assign(new Error('会话正被其他进程使用，暂时无法确认只读权限。'), { code: 'BUSY' })
  }
  if (/authenticat|unauthorized|log[ -]?in/i.test(message)) return new Error('请先登录 Codex。')
  if (/^(?:temporarily unavailable|(?:service|server) (?:is )?(?:temporarily )?unavailable|(?:request |connection )?timed? out|connection (?:closed|reset|refused))\b/i.test(message)) {
    return interrupted()
  }
  return new Error('暂时无法连接此 Codex 会话，请稍后重试。')
}

// Local newline-delimited JSON-RPC. This client never accepts a server request for
// approval or starts a model turn. Explicit comment submissions go to the desktop queue.
export class CodexRPC {
  #child
  #done
  #seq = 0
  #pending = new Map()
  #closed = false

  constructor(executable, cwd, projects = false) {
    const child = this.#child = spawn(executable, ['app-server', '--stdio'], {
      cwd, stdio: ['pipe', 'pipe', 'ignore']
    })
    this.#done = new Promise(resolve => child.once('close', resolve))
    child.once('error', () => this.#fail(new Error('无法启动 Codex，请检查桌面应用或命令行工具。')))
    child.once('close', () => this.#fail())
    child.stdin.on('error', () => this.#fail())
    child.stdout.on('error', () => this.#fail())
    const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
    input.on('error', () => this.#fail())
    input.on('line', line => {
      if (this.#closed) return
      let msg
      try { msg = JSON.parse(line) } catch { return this.#fail(new Error('无法解析 Codex 的响应。')) }
      if (!msg || msg.id == null) return
      if (msg.method) {
        this.#send({ id: msg.id, error: { code: -32601, message: 'Unsupported server request' } })
        return
      }
      const entry = this.#pending.get(msg.id)
      if (!entry) return
      this.#pending.delete(msg.id)
      clearTimeout(entry.timeout)
      if (msg.error) entry.reject(Object.assign(rpcError(msg.error),{rpcCode:msg.error.code}))
      else entry.resolve(msg.result)
    })
    this.ready = this.call('initialize', {
      clientInfo: { name: 'forma', title: 'Forma', version: '0.2.5' },
      capabilities: projects ? { experimentalApi: true } : undefined
    }).then(() => this.#send({ method: 'initialized' }))
  }

  get closed() { return this.#closed }

  #send(msg) {
    this.#child.stdin.write(JSON.stringify(msg) + '\n')
  }

  #fail(error = interrupted()) {
    if (this.#closed) return
    this.#closed = true
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timeout)
      entry.reject(error)
    }
    this.#pending.clear()
    this.#child.stdin.end()
    const terminate = setTimeout(() => this.#child.kill(), 600)
    terminate.unref()
    this.#done.then(() => clearTimeout(terminate))
  }

  call(method, params) {
    if (this.#closed) return Promise.reject(interrupted())
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => this.#fail(Object.assign(new Error('Codex 响应超时，请稍后重试。'), {code:'ETIMEDOUT'})), 10_000)
      this.#pending.set(id, { resolve, reject, timeout })
      this.#send({ id, method, params })
    })
  }

  async close() {
    this.#fail()
    await this.#done
  }
}
