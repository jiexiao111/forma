import {spawnSync} from 'node:child_process'

// Only a definitive rejection of the POST allows a later, explicit retry.
// Transport errors and failures of a follow-up GET remain ambiguous.
export class CreationDenied extends Error {}

function validRepo(repo) {
  return typeof repo==='string' && /^[\w-]+\/[\w.-]+$/.test(repo) &&
    !/\/\.{1,2}$|\.git$/i.test(repo)
}

// Parse only direct GitHub remotes. Do not forward userinfo or accept a separate
// destination for API calls, even if a push URL uses a different transport.
export function githubRepository(fetchUrl,pushUrl) {
  function parse(url) {
    const repo=typeof url==='string' && /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1]
    if (!validRepo(repo)) throw Error('仅支持不含凭据的 GitHub HTTPS 或 SSH 仓库地址。')
    return repo
  }
  const repo=parse(fetchUrl)
  if (parse(pushUrl).toLowerCase()!==repo.toLowerCase()) throw Error('GitHub 拉取与推送仓库不一致。')
  return repo
}

function credential(repo,cwd,env) {
  let token=env.GH_TOKEN || env.GITHUB_TOKEN
  if (!token) {
    // Keep the helper response out of command arguments, errors and inherited stdio.
    const result=spawnSync('git',['-c','credential.interactive=false','credential','fill'],{
      cwd,env:{...env,GIT_TERMINAL_PROMPT:'0',GIT_ASKPASS:'/usr/bin/false',SSH_ASKPASS:'/usr/bin/false',GCM_INTERACTIVE:'never'},
      input:'protocol=https\nhost=github.com\npath='+repo+'.git\n\n',
      encoding:'utf8',timeout:10000,maxBuffer:65536
    })
    if (result.status===0) {
      const fields=result.stdout.split(/\r?\n/)
      if (fields.includes('protocol=https') && fields.includes('host=github.com'))
        token=fields.find(line=>line.startsWith('password='))?.slice(9)
    }
  }
  if (typeof token!=='string' || !/^[\w.~+/-]+=*$/.test(token)) throw Error('缺少可用的 GitHub API 凭据。')
  return token
}

function checkBranch(branch) {
  if (typeof branch!=='string' || !/^[\w][\w./-]*$/.test(branch) || /^(main$|refs\/)/i.test(branch) ||
      branch.includes('..') || branch.split('/').some(s=>!s || s.startsWith('.') || /\.lock$|\.$/i.test(s)))
    throw Error('请核对 GitHub 功能分支名。')
}

export function github(repo,{cwd,fetchImpl=globalThis.fetch,env=process.env}={}) {
  if (!validRepo(repo)) throw Error('GitHub 仓库名无效。')
  const endpoint='https://api.github.com/repos/'+repo+'/pulls'
  const matches=name=>typeof name==='string' && name.toLowerCase()===repo.toLowerCase()
  let token
  async function request(query,body) {
    token??=credential(repo,cwd,env)
    let response
    try {
      response=await fetchImpl(endpoint+query,{
        method:body ? 'POST' : 'GET',redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
        body:body ? JSON.stringify(body) : undefined
      })
      if (response.status===(body ? 201 : 200)) return await response.json()
    } catch {
      if (body) return undefined
      throw Error('无法核对 GitHub PR，请检查网络或服务状态。')
    }
    if (body && (response.status>=500 || [408,422].includes(response.status))) return undefined
    if ([401,403,404,429].includes(response.status)) {
      if (body) throw new CreationDenied('GitHub 拒绝创建 PR，请核对登录、仓库权限和请求限额后重试。')
      throw Error('请核对 GitHub 登录、仓库权限和请求限额。')
    }
    throw Error('GitHub PR 请求未成功。')
  }

  function normalize(pr,branch,number) {
    if (!Number.isSafeInteger(pr?.number) || pr.number<=0 || number!==undefined && pr.number!==number ||
        !matches(pr.head?.repo?.full_name) || !matches(pr.base?.repo?.full_name) ||
        pr.head.ref!==branch || pr.base.ref!=='main' ||
        typeof pr.head.sha!=='string' || !/^[a-f0-9]{40}$/.test(pr.head.sha) ||
        pr.html_url!=='https://github.com/'+pr.base.repo.full_name+'/pull/'+pr.number ||
        !['open','closed'].includes(pr.state)) throw Error('GitHub PR 的仓库、分支或记录不符。')
    const result={number:pr.number,url:pr.html_url,sha:pr.head.sha,state:pr.state}
    // An open PR can already have a test merge SHA. The list endpoint
    // reports merged_at, while a single PR also carries a merged boolean.
    const merged=pr.merged_at!=null
    if ((number!==undefined || pr.merged!==undefined) && pr.merged!==merged)
      throw Error('GitHub PR 的合并状态不完整或不一致。')
    if (!merged) return result
    if (pr.state!=='closed' || typeof pr.merged_at!=='string' ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(pr.merged_at) ||
        !Number.isFinite(Date.parse(pr.merged_at)) ||
        typeof pr.merge_commit_sha!=='string' || !/^[a-f0-9]{40}$/.test(pr.merge_commit_sha))
      throw Error('无法核实 GitHub PR 的合并时间或提交。')
    return {...result,state:'merged',mergeSha:pr.merge_commit_sha}
  }
  async function get(branch,number) {
    checkBranch(branch)
    if (!Number.isSafeInteger(number) || number<=0) throw Error('请核对 GitHub PR 编号。')
    return normalize(await request('/'+number),branch,number)
  }
  async function find(branch) {
    checkBranch(branch)
    const query=new URLSearchParams({state:'all',head:repo.split('/')[0]+':'+branch,base:'main',per_page:2})
    const list=await request('?'+query)
    if (!Array.isArray(list) || list.length>1) throw Error('无法唯一确定对应的 GitHub PR。')
    return list.length ? normalize(list[0],branch) : null
  }
  async function create({branch,sha,title,body}) {
    checkBranch(branch)
    if (typeof sha!=='string' || !/^[a-f0-9]{40}$/.test(sha) || typeof title!=='string' || !title.trim() || typeof body!=='string')
      throw Error('创建 PR 的提交、标题或说明无效。')
    const result=await request('',{head:branch,base:'main',title,body})
    // The server may have received a POST even when we lost its response.
    // Reconcile once by identity and commit. Never replay the write.
    const pr=result===undefined ? await find(branch) : normalize(result,branch)
    if (!pr) throw Error('未能确认 PR 创建结果，请先核对远端。')
    if (pr.sha!==sha || pr.state!=='open') throw Error('GitHub PR 的提交或状态已变化。')
    return pr
  }
  return {find,get,create}
}
