// Desktop experiment only. A reloaded list did not block apply_patch in the
// desktop trial. Do not use this as an authorization or production write gate.
import {lstatSync,readFileSync,readdirSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import {basename,dirname,extname,join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual as equal} from 'node:util'
import {readPolicy,checkedPolicy,protectedNames} from './policy.mjs'
import {readTurn} from './turn.mjs'

function project({cwd,folder,profile,extensions,useAsDefault=false,pair}) {
  if (!/^forma-session-probe-[a-zA-Z0-9]+$/.test(basename(cwd)) ||
      !/^forma_trial_[a-zA-Z0-9]+$/.test(profile) ||
      (pair ? !['A','B'].includes(pair.key) || folder!==join(cwd,'task-'+pair.key) || useAsDefault :
        folder!==join(cwd,'task')) ||
      typeof useAsDefault!=='boolean' || !Array.isArray(extensions) || !extensions.length ||
      extensions.some(e=>!/^\.[a-z0-9]+$/i.test(e))) {
    throw Error('只允许独立的临时测试工程和明确的文件类型。')
  }
  const config=join(cwd,'.codex','config.toml')
  const hidden=protectedNames.map(name=>JSON.stringify(name)+' = "read"').join(', ')
  const initialProfile=useAsDefault ? profile : ':workspace'
  const header=`default_permissions = "${initialProfile}"\n[permissions.${profile}]\nextends = ":workspace"\n[permissions.${profile}.filesystem]\n":workspace_roots" = { ${hidden} }\n`
  const types=new Set(extensions.map(e=>e.toLowerCase()))
  function check(path) {
    if (!path.startsWith(folder+'/') || resolve(path)!==path || /[\x00-\x1f*?\[\]\\]/.test(path) ||
        !types.has(extname(path).toLowerCase()) || realpathSync(dirname(path))!==dirname(path)) {
      throw Error('路径不属于测试清单。')
    }
    const stat=lstatSync(path,{throwIfNoEntry:false})
    if (stat && (!stat.isFile() || stat.nlink!==1)) throw Error('只支持普通文件。')
    return stat
  }
  function scan(dir=folder,paths=[]) {
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const p=join(dir,entry.name)
      if (entry.isSymbolicLink()) throw Error('实验目录不能使用符号链接。')
      if (entry.isDirectory()) scan(p,paths)
      else if (types.has(extname(p).toLowerCase())) {
        check(p)
        paths.push(p)
      }
    }
    return paths
  }
  function directoryId(dir) {
    const s=lstatSync(dir,{bigint:true})
    if (!s.isDirectory() || realpathSync(dir)!==dir) throw Error('测试目录无效。')
    return [s.dev,s.ino]
  }
  const ids=()=>[cwd,folder,dirname(config)].map(directoryId)
  const initial=ids()
  function read() {
    if (!equal(ids(),initial)) throw Error('测试目录已更换。')
    const stat=lstatSync(config)
    if (!stat.isFile() || stat.nlink!==1) throw Error('测试配置无效。')
    return readFileSync(config,'utf8')
  }
  function replace(source,next) {
    const temp=config+'.'+randomUUID()
    writeFileSync(temp,next,{flag:'wx',mode:0o600})
    try {
      if (read()!==source) throw Error('测试配置已被外部修改。')
      renameSync(temp,config)
    } catch(error) {
      unlinkSync(temp)
      throw error
    }
  }
  if (pair?.read) return {header,config,scan,check,read:pair.read,replace:pair.replace}
  return {header,config,scan,check,read,replace}
}

const rules=paths=>paths.map(p=>JSON.stringify(p)+' = "read"\n').join('')

// One owner of the disposable project's config, two independent snapshots.
// Rebuild from the latest pair synchronously, never from a stale per-turn copy.
export function preparePair(cwd) {
  const slots={},options={},owners={}
  for (const key of ['A','B']) {
    const opts={cwd,folder:join(cwd,'task-'+key),profile:'forma_trial_'+basename(cwd).slice(-6)+key,
      extensions:['.md','.markdown'],pair:{key}}
    const p=project(opts)
    owners[key]=p
    const paths=p.scan().sort()
    if (!paths.length) throw Error('实验任务清单为空。')
    slots[key]=p.header+rules(paths)
    options[key]=opts
  }
  const configOf=({A,B})=>A+B.slice(B.indexOf('\n')+1)
  writeFileSync(owners.A.config,configOf(slots),{flag:'wx',mode:0o600})
  for (const key of ['A','B']) {
    const owner=owners[key]
    options[key].pair.read=()=>{
      if (owner.read()!==configOf(slots)) throw Error('测试配置已被外部修改。')
      return slots[key]
    }
    options[key].pair.replace=(source,next)=>{
      if (source!==slots[key]) throw Error('本次清单已变化。')
      owner.replace(configOf(slots),configOf({...slots,[key]:next}))
      slots[key]=next
    }
  }
  return options
}

// Use before thread/start, which must explicitly select this named profile.
export function prepareProfile(options) {
  const {header,config,scan}=project(options)
  const paths=scan().sort()
  writeFileSync(config,header+rules(paths),{flag:'wx',mode:0o600})
  return paths
}

// Before a new thread exists there is no turn to inspect. Require an exact,
// fresh scan here, then independently check the saved and active policies.
export function startupPaths(options) {
  const {header,scan,read}=project(options)
  const paths=scan().sort()
  if (!paths.length || read()!==header+rules(paths)) throw Error('首轮清单与测试文件不一致。')
  return paths
}

// Append only. Keep the turn's effective permissions separate from the saved settings.
export function desktopList(options,{saved=readPolicy,turn=readTurn}={}) {
  const {cwd,profile,home,threadId,projectId,folder}=options
  const {header,scan,check,read,replace}=project(options)
  let source=read()
  if (!source.startsWith(header) || !projectId) throw Error('无法确认专用配置。')
  const suffix=' = "read"'
  const paths=source.slice(header.length).split('\n').filter(Boolean).map(line=>{
    if (!line.endsWith(suffix)) throw Error('测试配置包含未知设置。')
    return JSON.parse(line.slice(0,-suffix.length))
  })
  if (header+rules(paths)!==source) throw Error('测试配置包含未知设置。')
  const known=new Set(paths)
  let baseline,lastSeen,previous,working=false
  function verify() {
    if (read()!==source) throw Error('测试配置已被外部修改。')
    for (const p of paths) check(p)
    const expected={cwd,projectId,threadId,paths,baseline}
    const row=saved(home,threadId)
    const settings=checkedPolicy(row,expected)
    const current=turn(home,threadId)
    if (!current.id || !equal(current.profile,{id:profile,extends:':workspace'}) ||
        current.reviewer!=='auto_review') throw Error('无法确认本轮使用的权限配置。')
    const active=checkedPolicy({...row,cwd:current.cwd,approval_mode:current.approval,
      sandbox_policy:JSON.stringify(current.policy)},expected)
    lastSeen=current.id
    if (!settings || !active || current.id===previous) return
    if (!equal(active,settings)) throw Error('会话与本轮的权限范围不一致。')
    baseline=active
    return current.id
  }
  if (!verify()) throw Error('初始清单尚未在桌面会话中生效。')

  function refresh(reserved=[]) {
    const id=verify()
    const added=[...new Set([...scan(),...reserved])].filter(p=>!known.has(p))
    if (!added.length) return id
    const next=source+rules(added.sort())
    replace(source,next)
    previous=lastSeen
    for (const p of added) known.add(p)
    paths.push(...added)
    source=next
  }

  async function stage(drafts,publish,{timeoutMs=90000,intervalMs=250,signal}={}) {
    if (working || !Array.isArray(drafts) || !drafts.length) throw Error('请一次提交一批新稿。')
    const documents=drafts.map(({name,text,create=true})=>{
      if (create!==true || typeof name!=='string' || typeof text!=='string') throw Error('只支持新稿。')
      return {name,text,create}
    })
    const targets=documents.map(({name})=>folder+'/'+name)
    if (new Set(targets.map(p=>p.normalize().toLowerCase())).size!==targets.length) throw Error('新稿名称重复。')
    const deadline=performance.now()+timeoutMs
    working=true
    try {
      do {
        signal?.throwIfAborted()
        if (targets.some(check)) throw Error('新稿路径已占用。')
        const id=refresh(targets)
        if (performance.now()>=deadline) throw Error('等待桌面会话加载清单超时，未创建新稿。')
        if (id) {
          signal?.throwIfAborted()
          if (read()!==source || targets.some(check)) throw Error('测试配置或新稿路径已变化。')
          return await publish({threadId,documents,turnId:id})
        }
        await delay(intervalMs,undefined,{signal})
      } while (true)
    } finally { working=false }
  }
  return {refresh:()=>refresh(),stage,get identity(){ return baseline.identity }}
}
