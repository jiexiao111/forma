import { createServer, createConnection } from 'node:net'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chmodSync } from 'node:fs'
import { MAX_BYTES, Failure } from './library.mjs'
import { describe } from './http.mjs'

// One request per local socket. The document HTTP server never accepts a
// thread ID to bind, and the agent never receives the browser editing URL.
export async function readMessage(stream,framed=false) {
  const chunks=[]
  let size=0
  for await (const chunk of stream.iterator({destroyOnReturn:false})) {
    size+=chunk.length
    if (size>MAX_BYTES*6+65536) throw new Failure('请求过大，请分段提交建议。')
    const end=framed ? chunk.indexOf(10) : -1
    if (end>=0) { chunks.push(chunk.subarray(0,end));break }
    chunks.push(chunk)
  }
  try {
    const value=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (value && typeof value==='object' && !Array.isArray(value)) return value
  } catch {}
  throw new Failure('请提供有效的 JSON 对象。')
}

export async function serveAgent(app,home) {
  const name='forma-'+randomBytes(12).toString('hex')+'.sock'
  let address=join(home,name)
  // macOS limits socket paths to 103 bytes, including the directory.
  if (Buffer.byteLength(address)>103) address=join(tmpdir(),name)
  if (Buffer.byteLength(address)>103) address=join('/tmp',name)
  const server=createServer(async socket=>{
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(20000,()=>socket.destroy())
    try {
      const request=await readMessage(socket,true)
      const result=await app.fromThread(request)
      socket.end(JSON.stringify({result}))
    } catch(e) { socket.end(JSON.stringify({error:describe(e)})) }
  })
  await new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(address,resolve)
  })
  chmodSync(address,0o600)
  return server
}

export async function sendAgent(address,command) {
  const socket=createConnection(address)
  socket.setTimeout(20000,()=>socket.destroy(new Error('Forma 响应超时。')))
  try {
    socket.write(JSON.stringify(command)+'\n')
    const {result,error}=await readMessage(socket)
    if (error) throw new Failure(error)
    if (!result) throw new Failure('无法确认 Forma 的响应。')
    return result
  } finally { socket.destroy() }
}
