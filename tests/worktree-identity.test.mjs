import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {identifyWorktree,unregisteredWorktrees,confirmedMissing,confirmedEmpty} from '../service/worktree-identity.mjs'

function fixture(t) {
  const temp=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'forma-tree-')))
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
  const main=join(temp,'主目录'), root=join(temp,'任务 1','项目')
  fs.mkdirSync(main)
  const git=(...args)=>execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null',
    '-c','user.name=Test','-c','user.email=test@example.invalid',...args],{cwd:main,stdio:'pipe',
    env:{PATH:'/usr/bin:/bin',TMPDIR:process.env.TMPDIR,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','-q')
  fs.mkdirSync(join(main,'docs'))
  fs.writeFileSync(join(main,'docs','same.md'),'# 示例')
  git('add','.')
  git('commit','-qm','base')
  git('worktree','add','--detach',root)
  const identity=JSON.parse(JSON.stringify(identifyWorktree(join(root,'docs'))))
  assert.equal(identity.root,root)
  assert.equal(identity.common,join(main,'.git'))
  return {temp,main,root,identity,git}
}

test('identify only linked worktrees with matching forward and reverse pointers',t=>{
  const {temp,main,root,identity}=fixture(t)
  const {directories,...rootIdentity}=identity
  assert.deepEqual(identifyWorktree(root),rootIdentity)
  assert.equal(directories[0][0],join(root,'docs'))
  assert.equal(identifyWorktree(join(main,'docs')),undefined)
  assert.equal(identifyWorktree(temp),undefined)
  fs.mkdirSync(join(root,'docs','.git'))
  assert.equal(identifyWorktree(join(root,'docs')),undefined)
  fs.writeFileSync(join(identity.admin,'gitdir'),join(main,'.git'))
  assert.equal(identifyWorktree(root),undefined)
})

test('a missing registered tree is retained, then Git removal may reclaim its task parent too',async t=>{
  const {temp,main,root,identity,git}=fixture(t)
  const other=join(temp,'任务 2','项目')
  git('worktree','add','--detach',other)
  const active=identifyWorktree(other)
  fs.renameSync(root,root+'-away')
  assert.equal((await unregisteredWorktrees([identity,active])).size,0)
  assert.equal(confirmedMissing(identity,root),false)
  fs.renameSync(root+'-away',root)
  git('worktree','remove',root)
  fs.rmdirSync(dirname(root))
  const gone=await unregisteredWorktrees([identity,active])
  assert.deepEqual([...gone],[identity])
  assert(confirmedMissing(identity,root))
  assert(confirmedEmpty(identity,root))
  assert(confirmedMissing(identity,join(root,'docs','same.md')))
  for (const scope of [other,main,root+'-away']) {
    assert.equal(confirmedMissing(identity,join(scope,'docs','missing.md')),false)
  }
  fs.mkdirSync(dirname(root))
  assert.equal(confirmedMissing(identity,root),false)
})

test('deregistered trees with leftovers only confirm missing files and never follow links',async t=>{
  const {temp,root,identity}=fixture(t)
  fs.renameSync(identity.admin,join(temp,'detached'))
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  fs.unlinkSync(join(root,'.git'))
  assert((await unregisteredWorktrees([identity])).has(identity))
  assert.equal(confirmedMissing(identity,root),false)
  assert.equal(confirmedMissing(identity,join(root,'docs','same.md')),false)
  assert(confirmedMissing(identity,join(root,'docs','deleted.md')))
  const lstat=fs.lstatSync
  const denied=t.mock.method(fs,'lstatSync',(file,...args)=>{
    if (file===join(root,'docs')) throw Object.assign(Error('offline'),{code:'EACCES'})
    return lstat(file,...args)
  })
  assert.equal(confirmedMissing(identity,join(root,'docs','deleted.md')),false)
  denied.mock.restore()
  assert(confirmedMissing(identity,join(root,'docs','deleted.md')))
  assert.equal(confirmedEmpty(identity,root),false)
  fs.symlinkSync(join(temp,'offline'),join(root,'link'))
  assert.equal(confirmedMissing(identity,join(root,'link','deleted.md')),false)
  fs.mkdirSync(join(root,'docs','.git'))
  assert.equal(confirmedMissing(identity,join(root,'docs','deleted.md')),false)
  fs.renameSync(join(root,'docs'),join(root,'old'))
  fs.mkdirSync(join(root,'docs'))
  assert.equal(confirmedMissing(identity,join(root,'docs','deleted.md')),false)
  assert.equal(confirmedEmpty(identity,join(root,'docs')),false)
  fs.renameSync(root,root+'-away')
  fs.mkdirSync(root)
  assert.equal(confirmedMissing(identity,join(root,'docs','same.md')),false)
})

test('a different administrative name can still register the same path even when it is offline',async t=>{
  const {root,identity}=fixture(t)
  const moved=identity.admin+'-other'
  fs.renameSync(identity.admin,moved)
  fs.renameSync(root,root+'-away')
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  fs.writeFileSync(join(moved,'gitdir'),join(root.toUpperCase(),'.git')+'\n')
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  fs.unlinkSync(join(moved,'gitdir'))
  assert.equal((await unregisteredWorktrees([identity])).size,0)
})

test('distinguish a worktree move from a new checkout reusing the same administrative name',async t=>{
  const {temp,root,identity,git}=fixture(t)
  const other=join(temp,'任务 2','项目')
  fs.mkdirSync(dirname(other))
  git('worktree','move',root,other)
  assert.equal(identifyWorktree(other).adminId,identity.adminId)
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  git('worktree','remove',other)
  git('worktree','add','--detach',other)
  const active=identifyWorktree(other)
  assert.equal(active.admin,identity.admin)
  assert.notEqual(active.adminId,identity.adminId)
  const legacy={...identity,adminId:undefined}
  assert.deepEqual([...(await unregisteredWorktrees([legacy,identity,active]))],[identity])
  assert(confirmedMissing(identity,join(root,'docs','same.md')))
  assert.equal(fs.readFileSync(join(other,'docs','same.md'),'utf8'),'# 示例')
  fs.unlinkSync(join(other,'.git'))
  assert.equal(confirmedMissing(identity,root),false)
  assert.equal((await unregisteredWorktrees([identity])).size,0)
})

test('a surviving folder must be completely verifiable, including unindexed and hidden descendants',async t=>{
  const {temp,root,identity}=fixture(t)
  fs.renameSync(identity.admin,join(temp,'detached'))
  fs.unlinkSync(join(root,'.git'))
  assert((await unregisteredWorktrees([identity])).has(identity))
  const docs=join(root,'docs'), nested=join(docs,'.hidden')
  fs.unlinkSync(join(docs,'same.md'))
  fs.mkdirSync(nested)
  fs.writeFileSync(join(nested,'readme.txt'),'test')
  assert(confirmedEmpty(identity,root))
  assert(confirmedEmpty(identity,docs))
  fs.writeFileSync(join(nested,'draft.MARKDOWN'),'# other')
  assert.equal(confirmedEmpty(identity,docs),false)
  fs.unlinkSync(join(nested,'draft.MARKDOWN'))
  fs.symlinkSync(join(temp,'missing'),join(nested,'link'))
  assert.equal(confirmedEmpty(identity,docs),false)
  fs.unlinkSync(join(nested,'link'))
  fs.mkdirSync(join(nested,'.git'))
  assert.equal(confirmedEmpty(identity,docs),false)
  fs.rmdirSync(join(nested,'.git'))
  for (let i=0;i<128;i++) fs.mkdirSync(join(nested,String(i)))
  assert.equal(confirmedEmpty(identity,docs),false)
})

test('broken Git, replaced repositories and reused checkout paths never confirm removal',async t=>{
  const {root,identity,git}=fixture(t)
  const {common}=identity
  git('worktree','remove',root)
  assert((await unregisteredWorktrees([identity])).has(identity))
  const config=join(common,'config')
  const original=fs.readFileSync(config)
  fs.writeFileSync(config,'[broken')
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  fs.writeFileSync(config,original)
  fs.renameSync(common,common+'-offline')
  git('init','-q')
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  fs.renameSync(common,common+'-new')
  fs.renameSync(common+'-offline',common)
  git('worktree','add','--detach',root)
  assert.equal((await unregisteredWorktrees([identity])).size,0)
  assert.equal(confirmedMissing(identity,join(root,'missing.md')),false)
})
