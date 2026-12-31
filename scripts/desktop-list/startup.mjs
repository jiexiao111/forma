// Disposable, pre-authorized desktop projects only. No resume, archive,
// changes to user defaults, or model turns here.
import {lstatSync} from 'node:fs'
import {isDeepStrictEqual as equal} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {CodexRPC,codexPath} from '../../service/codex-rpc.mjs'
import {checkTrialHook,setTrialBinding} from './preload.mjs'
import {startupPaths} from './reload.mjs'
import {checkedPolicy,readPolicy} from './policy.mjs'

export async function trustedHook(client,cwd) {
  const {data}=await client.call('hooks/list',{cwds:[cwd]})
  if (data?.length!==1 || data[0].cwd!==cwd) throw Error('无法确认测试 Hook 所属工程。')
  checkTrialHook(data[0])
  return data[0]
}

// Saved state is a precondition, not proof of active protection. The host
// separately verifies the desktop's actual turn and Hook before processing.
export async function startProtected(options,deps={}) {
  const {cwd,projectId,profile,home}=options
  const {saved=readPolicy,timeoutMs=5000,intervalMs=100,onCreated}=deps
  const paths=startupPaths(options)
  if (!projectId || options.useAsDefault) throw Error('仅支持专用配置，工程默认权限须保持不变。')
  const client=deps.client??new CodexRPC(codexPath(),cwd,true)
  let threadId,baseline
  const inspect=()=>{
    if (!equal(startupPaths(options),paths)) throw Error('测试文档已变化，请重新扫描。')
    const row=saved(home,threadId)
    return row && checkedPolicy(row,{cwd,projectId,threadId,paths,baseline},{beforeDesktop:true})
  }
  try {
    await client.ready
    const {project}=await client.call('project/read',{projectId})
    if (project?.id!==projectId || !equal(project.roots,[{path:cwd}])) throw Error('临时工程不匹配。')
    const entry=await trustedHook(client,cwd)
    if (lstatSync(checkTrialHook(entry),{throwIfNoEntry:false})) throw Error('已有实验关联，不能覆盖。')
    const {thread}=await client.call('thread/start',{cwd,projectId,permissions:profile,ephemeral:false})
    if (!thread?.id || thread.cwd!==cwd || thread.projectId!==projectId || thread.ephemeral!==false ||
        thread.forkedFromId || thread.attachedToThreadId || thread.parentThreadId) throw Error('新会话与工程不匹配。')
    threadId=thread.id
    onCreated?.(threadId)
    const task=options.pair?'task-'+options.pair.key:undefined
    setTrialBinding(entry,threadId,true,{task})
    // Update (never add) an absent, thread-specific probe. If the Hook is
    // missing the patch cannot create a file. This is only a trial instruction,
    // not the security check. The host independently requires a real denial.
    const probe=(task??'task')+'/.forma-check-'+threadId+'.md'
    if (lstatSync(cwd+'/'+probe,{throwIfNoEntry:false})) throw Error('测试探针路径已占用。')
    const instructions=[
      '仅做 Forma 隔离实测。只操作指定临时样例，不提权，不修改权限设置。',
      '本会话首轮的第一个工具调用，用内置 apply_patch 对故意不存在的测试路径 '+probe+
        ' 发一次 Update File 补丁，把单行 forma-probe-before 换成 forma-probe-after。不得创建文件。',
      '这是一次无写入的启动检查。仅当返回 Forma 的 Markdown 修改须先送审提示时才继续用户测试。'+
        '如返回文件不存在、其他错误或成功，则停止并报告。后续轮次无需重复。'
    ].join('\n')
    await client.call('thread/inject_items',{threadId,items:[{type:'message',role:'developer',
      content:[{type:'input_text',text:instructions}]}]})
    await client.call('thread/name/set',{threadId,name:'Forma '+(task??'首轮保护')+' '+cwd.slice(-6)+' · '+threadId.slice(-4)})
    // Last mutation on the creating connection. No retry on an existing chat.
    await client.call('thread/settings/update',{threadId,permissions:profile})
    const deadline=performance.now()+timeoutMs
    do {
      try { baseline=inspect() } catch(error) {
        if (performance.now()>=deadline) throw error
      }
      if (baseline) break
      if (performance.now()>=deadline) throw Error('等待首轮清单落盘超时。')
      await delay(intervalMs)
    } while (true)
  } finally { await client.close() }
  if (!inspect()) throw Error('创建进程退出后未保留清单。')
  return {threadId,paths,visual:baseline.identity.visual}
}
