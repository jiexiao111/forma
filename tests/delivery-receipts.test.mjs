import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Library} from '../service/library.mjs'
import {Workspace} from '../service/workspace.mjs'
import {agentScope,readNamedDocuments,submitDocuments} from '../service/agent-documents.mjs'
import {rememberOrigins} from '../service/spec.mjs'
import {taskReview} from '../service/task-review.mjs'
import {verifyReceipts} from '../scripts/delivery/receipts.mjs'

// Exercise the actual ordinary submission, acceptance and persisted storage
// paths without a live service, Codex, a socket or a pre-existing user profile.
function fixture(t,original='甲\n乙\n丙') {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'forma-receipts-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=join(dir,'project'),home=join(dir,'profile'),author=randomUUID()
  mkdirSync(root)
  const library=new Library(home)
  const path=join(root,'甲.md')
  writeFileSync(path,original)
  const a=library.open({path},author)
  library.select(a,{folder:root,activeId:a.id,members:[a.id]})
  const w=new Workspace(library,a),scope=agentScope(w)
  const spec={feature:'功能',requests:['测试原话'],cases:[{action:'尝试',expected:'成功'}],
    decisions:[{id:'match',title:'工程归属'},{id:'choice',title:'临时选择'}]}
  submitDocuments(w,[
    {name:'甲.md',version:a.synced,edits:[
      {decision:'match',before:'甲',after:'一'},{decision:'match',before:'乙',after:'二'},
      {decision:'choice',before:'丙',after:'三'}]},
    {name:'子目录/乙.md',create:true,text:'新稿',decision:'choice'}
  ],[],author,spec)
  const names=['甲.md','子目录/乙.md']
  const saved=readNamedDocuments(w,names,author)
  const b=library.opened.get(library.index.find(x=>x.path===join(root,names[1])).id)
  const plan={scope,group:saved[0].pendingEdits[0].spec.group,
    authorHash:createHash('sha256').update(author).digest('hex'),
    documents:saved.map(d=>({name:d.document,edits:d.pendingEdits.map(p=>({id:p.id,decision:p.spec.decision}))}))}
  const check=()=>verifyReceipts(root,plan,{home})
  const accept=(doc,n=doc.data.pending.length,decision='accept')=>doc.decide({
    version:doc.state().version,ids:doc.data.pending.slice(0,n).map(p=>p.id),decision})
  const feedback=result=>taskReview({workspace:w,doc:a},
    {documentId:a.id,scope,group:plan.group,index:0,result},'taskfeedback')
  return {a,b,library,home,root,dir,w,author,plan,check,accept,feedback}
}

test('本批分次接受逐条核对，跨文档与决策收齐才通过，独立读取不写工作副本',t=>{
  const {a,b,library,w,author,plan,check,accept,feedback}=fixture(t)
  assert.equal(check(),'pending')
  feedback('skip')
  accept(a,1)
  assert.equal(check(),'pending')
  accept(b)
  assert.equal(check(),'pending')
  accept(a,1)
  const [saved]=readNamedDocuments(w,['甲.md'],author)
  assert.deepEqual(saved.specOrigins[0].acceptedIds,plan.documents[0].edits.slice(0,2).map(e=>e.id))
  assert(!('author' in saved.specOrigins[0]) && !('scope' in saved.specOrigins[0]))
  assert(!readNamedDocuments(w,['甲.md'],randomUUID())[0].specOrigins)
  assert.equal(check(),'pending')
  accept(a)
  const files=[a.metadata,b.metadata,library.indexPath,join(a.cwd,'current.md')]
  const before=files.map(file=>readFileSync(file))
  assert.equal(check(),'accepted')
  assert.deepEqual(files.map(file=>readFileSync(file)),before)
  plan.documents.pop()
  assert.throws(check)
})

test('同篇同项先接受再拒绝，即使手工改成相同正文也缺少回执',t=>{
  const {a,b,check,accept}=fixture(t)
  accept(a,1)
  accept(a,1,'reject')
  accept(a)
  accept(b)
  a.save({text:'一\n二\n三',version:a.state().version})
  assert.throws(check,/未找到接受记录/)
})

test('最后一条接受写入后中断，独立核对不补签，重启恢复后整批才可交付',t=>{
  const {a,b,home,check,accept}=fixture(t)
  accept(a)
  const persist=b.persist.bind(b)
  t.mock.method(b,'persist',()=>{
    if (readFileSync(b.path,'utf8')==='新稿') throw Error('中断')
    persist()
  })
  assert.throws(()=>accept(b))
  assert.equal(readFileSync(b.path,'utf8'),'新稿')
  const interrupted=readFileSync(b.metadata)
  assert.throws(check)
  assert.deepEqual(readFileSync(b.metadata),interrupted)
  const restored=new Library(home).open({docId:b.id})
  assert.deepEqual(restored.state().suggestions,[])
  assert.equal(check(),'accepted')
  assert.equal(readFileSync(b.path,'utf8'),'新稿')
})

test('调整反馈在接受前后均阻断交付，错误不暴露原话或路径',t=>{
  const {a,b,check,accept,feedback}=fixture(t)
  feedback('adjust')
  assert.throws(check,/体验反馈仍要求调整/)
  accept(a)
  accept(b)
  assert.throws(check,e=>/体验反馈仍要求调整/.test(e.message) && !/测试原话|甲\.md|profile/.test(e.message))
})

test('旧版来源不能补作回执，其他待审和改稿替换不得串用',t=>{
  const {a,b,check,accept,author}=fixture(t)
  accept(a)
  accept(b)
  const [origin]=a.data.specOrigins
  const {acceptedIds}=origin
  delete origin.acceptedIds
  a.persist()
  assert.throws(check,/缺少本批逐条接受记录/)
  origin.acceptedIds=acceptedIds
  a.persist()
  assert.equal(check(),'accepted')
  b.suggest(b.synced,[{before:'新稿',after:'其他'}],randomUUID())
  assert.throws(check,/其他建议/)
  accept(b,1,'reject')
  a.suggest(a.synced,[{before:'一',after:'另一次改稿'}],author)
  assert.throws(check,/其他建议/)
})

test('同会话覆盖尚未接受的建议、来源或正文变化均须复核',t=>{
  const {a,b,check,author}=fixture(t)
  writeFileSync(b.path,'外部正文')
  assert.throws(check,/文档内容已变化/)
  writeFileSync(b.path,'')
  assert.equal(check(),'pending')
  a.suggest(a.synced,[{before:'甲',after:'新建议'}],author)
  assert.throws(check,/本批建议已变化/)
})

test('分次接受时可重新定位，未触及待审范围的额外保存也不能混入登记稿',t=>{
  const {a,plan,check,accept}=fixture(t)
  plan.documents[0].hash=createHash('sha256').update('一\n二\n三').digest('hex')
  accept(a,1)
  assert.equal(check(),'pending')
  a.save({text:'额外变更\n一\n乙\n丙',version:a.state().version})
  assert.throws(check,/登记稿不符/)
})

test('带 BOM 和 CRLF 的同一登记稿在分次接受前后均按实际字节核对',t=>{
  const {a,b,plan,check,accept}=fixture(t,'\uFEFF甲\r\n乙\r\n丙')
  const final='\uFEFF一\r\n二\r\n三'
  plan.documents[0].hash=createHash('sha256').update(final).digest('hex')
  assert.equal(check(),'pending')
  accept(a,1)
  assert.equal(readFileSync(a.path,'utf8'),'\uFEFF一\r\n乙\r\n丙')
  assert.equal(check(),'pending')
  accept(a)
  accept(b)
  assert.equal(check(),'accepted')
  assert.equal(readFileSync(a.path,'utf8'),final)
})

test('写入失败回滚保留旧回执和待审项，历史去重且保留最近 20 项',t=>{
  const {a,check,accept}=fixture(t)
  accept(a,1)
  const saved=structuredClone(a.data.specOrigins), second=a.data.pending[0]
  a.persist=()=>{ throw Error('模拟存盘失败') }
  assert.throws(()=>a.replacePending(new Map([[second.id,null]]),[second],a.synced),/模拟存盘失败/)
  assert.deepEqual(a.data.specOrigins,saved)
  assert.equal(a.data.pending[0],second)
  assert.equal(check(),'pending')
  const combined=rememberOrigins(saved,[second,second])
  assert.equal(combined[0].acceptedIds.length,2)
  assert.equal(saved[0].acceptedIds.length,1)
  const next=rememberOrigins(saved,Array.from({length:22},()=>({...second,spec:{...second.spec,group:randomUUID()}})))
  assert.equal(next.length,20)
  assert(!next.some(x=>x.group===second.spec.group))
})

test('核对原普通会话和任务成员，切换显示不串用，解绑、权限变化或成员缺失均停止',t=>{
  const {a,b,plan,library,author,check,accept}=fixture(t)
  accept(a)
  accept(b)
  const owner=library.index.find(d=>d.id===a.id)
  a.attach(randomUUID())
  assert.equal(check(),'accepted')
  const original=a.data.sessions.find(s=>s.id===author)
  original.kind='readonly'
  a.persist()
  assert.throws(check)
  original.kind='ordinary'
  a.persist()
  library.select(a,{...owner.workspace,members:[a.id]})
  assert.throws(check)
  library.select(a,{...owner.workspace,members:[a.id,b.id]})
  assert.equal(check(),'accepted')
  delete owner.ordinaryThreadId
  writeFileSync(library.indexPath,JSON.stringify(library.index))
  assert.throws(check)
  owner.ordinaryThreadId=author
  writeFileSync(library.indexPath,JSON.stringify(library.index))
  plan.authorHash='0'.repeat(64)
  assert.throws(check)
})

test('拒绝路径越界、链接、目录换代及记录缺失，不尝试修补资料库',t=>{
  const {a,b,plan,home,root,dir,check}=fixture(t)
  const doc=plan.documents[1],name=doc.name
  for (const bad of ['../甲.md','子目录/../甲.md','.git/甲.md','/甲.md','子目录//乙.md']) {
    doc.name=bad
    assert.throws(check)
  }
  doc.name=name
  assert.equal(check(),'pending')
  renameSync(b.path,join(dir,'temp.md'))
  symlinkSync(join(dir,'temp.md'),b.path)
  assert.throws(check)
  renameSync(join(dir,'temp.md'),b.path)
  renameSync(root,root+'-old')
  mkdirSync(join(root,'子目录'),{recursive:true})
  writeFileSync(a.path,'甲\n乙\n丙')
  writeFileSync(b.path,'')
  assert.throws(check)
  rmSync(root,{recursive:true})
  renameSync(root+'-old',root)
  assert.equal(check(),'pending')
  renameSync(b.metadata,join(home,'记录备份'))
  assert.throws(check,e=>!e.message.includes(home))
  symlinkSync(join(home,'记录备份'),b.metadata)
  assert.throws(check)
})
