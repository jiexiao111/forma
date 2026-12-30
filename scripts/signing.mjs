import { execFileSync, spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const codesign='/usr/bin/codesign'
const pinPath=join(homedir(),'Library/Application Support/Forma/signing-identity')
const appId='com.github.jiexiao111.forma'
const helperId=appId+'.trash'
const helper=app=>join(app,'Contents/Helpers/FormaTrash')

export function parsePin(raw) {
  if (!/^[a-f0-9]{40}\n?$/i.test(raw)) throw new Error('Forma 签名指纹无效，请核对本机配置。')
  return raw.trim().toUpperCase()
}

export function readPin() {
  try { return parsePin(readFileSync(pinPath,'utf8')) }
  catch (error) { if (error.code==='ENOENT') return null; throw error }
}

// Authenticate the actual signature before inspecting the public leaf.
// An unreadable certificate is not evidence of an ad hoc build.
export function signer(file,identifier) {
  const path=resolve(file)
  execFileSync(codesign,['--verify','--strict',path],{stdio:'pipe'})
  const cwd=mkdtempSync(join(tmpdir(),'forma-signer-'))
  try {
    const result=spawnSync(codesign,['-d','--verbose=2','-r-','--extract-certificates',path],
      {cwd,encoding:'utf8'})
    if (result.status!==0) throw new Error('无法读取签名。'+path)
    const details=result.stderr+'\n'+result.stdout
    if (/^Signature=adhoc$/m.test(details)) return null
    const leaf=new X509Certificate(readFileSync(join(cwd,'codesign0')))
    if (!(Date.parse(leaf.validFrom)<=Date.now() && Date.now()<Date.parse(leaf.validTo))) {
      throw new Error('Forma 签名证书不在有效期内。')
    }
    const pin=parsePin(leaf.fingerprint.replaceAll(':',''))
    // Require exactly the stable, certificate-bound rule on every release.
    // A CDHash or an identifier alone cannot establish identity across builds.
    if (identifier) {
      const rule='identifier "'+identifier+'" and certificate leaf = H"'+pin+'"'
      const actual=details.match(/^designated => (.+)$/m)?.[1]
      if (actual?.replace(/H"([a-f0-9]{40})"/i,s=>s.toUpperCase())!==rule) {
        throw new Error('本机签名规则不匹配，已停止更新。'+path)
      }
    }
    return pin
  } finally { rmSync(cwd,{recursive:true,force:true}) }
}

export function bundleSigners(app) {
  return {app:signer(app,appId),helper:signer(helper(app),helperId)}
}

export function checkTransition(previous,next,pin,migrate=false) {
  if (previous.app!==previous.helper || next.app!==pin || next.helper!==pin) {
    throw new Error('应用和助手必须使用同一本机签名身份。')
  }
  if (previous.app!==null && previous.app!==pin) {
    throw new Error('已安装版本的签名身份发生变化，请先恢复原证书配置。')
  }
  if (previous.app===null && pin && !migrate) {
    throw new Error('首次切换到本机证书请运行 node scripts/update.mjs --migrate-signing。')
  }
  if (migrate && !pin) throw new Error('未配置本机签名，不能迁移。')
}

function signBundle(app) {
  const pin=readPin()
  if (!pin && existsSync('/Applications/Forma.app') && signer('/Applications/Forma.app')) {
    throw new Error('本机签名配置丢失，不能改用临时签名。')
  }
  for (const [path,id] of [[helper(app),helperId],[app,appId]]) {
    execFileSync(codesign,['--force','--sign',pin ?? '-','--identifier',id,
      '--timestamp=none',path],{stdio:'inherit'})
  }
  const signed=bundleSigners(app)
  if (signed.app!==pin || signed.helper!==pin) throw new Error('构建签名与本机配置不一致。')
  console.log(pin ? '已核对本机签名和证书有效期。' : '使用临时签名，更新后可能需要重新授权。')
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { signBundle(process.argv[2]) }
  catch (error) { console.error('签名未完成。',error.message); process.exitCode=1 }
}
