import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {CodexBridge} from './codex.mjs'

// Source-level service tests can supply their own temporary library.
export const home=resolve(process.env.FORMA_HOME || join(homedir(),'Library/Application Support/Forma'))
export const defaultPort=process.env.FORMA_HOME ? 0 : 43821
export const enableAgent=true
export function options(desktop,sidebar) {
  return {bridge:new CodexBridge({desktop}),detectSession:request=>sidebar.request(request)}
}
