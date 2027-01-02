import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Library} from '../service/library.mjs'
import {Workspace} from '../service/workspace.mjs'
import {agentScope,readNamedDocuments,submitDocuments} from '../service/agent-documents.mjs'
import {attachSpec,rememberOrigins} from '../service/spec.mjs'
import {contributionPath,contributionHeader} from '../service/contribution-index.mjs'
import {digest,readLocal,sealBatch} from '../scripts/delivery/scope.mjs'
import {recoverBatch} from '../scripts/delivery/recover.mjs'
import {verifyReceipts} from '../scripts/delivery/receipts.mjs'

const file=text=>({bytes:Buffer.from(text),hash:digest(text),mode:'100644'})

test('临时 Forma 资料库逐条接受 Skill 建议后，恢复结果与接受前登记一致',t=>{
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'forma-recover-')))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=join(tmp,'project'),home=join(tmp,'forma'),name='skills/forma/SKILL.md'
  mkdirSync(join(root,'skills/forma'),{recursive:true})
  writeFileSync(join(root,name),'甲\n乙')
  const author=randomUUID(),library=new Library(home),doc=library.open({path:join(root,name)},author)
  library.select(doc,{folder:root,activeId:doc.id,members:[doc.id]})
  const w=new Workspace(library,doc),scope=agentScope(w)
  const read=()=>({scope,authorHash:digest(author),docs:readNamedDocuments(w,[name],author)})
  const local=path=>readLocal(root,path),base=local(name)
  const spec={feature:'测试',requests:['原话'],cases:[{action:'使用',expected:'打开'}],
    decisions:[{id:'entry',title:'用法',review:{expected:'可打开',findings:'已打开'},index:false}]}
  const documents=[{name,decision:'entry',version:doc.synced,edits:[{before:'甲',after:'一'},{before:'乙',after:'二'}]}]
  submitDocuments(w,documents,[],author,spec)
  const plan=sealBatch([name],read(),local)
  const recover=()=>recoverBatch([name],read(),()=>base,local,{group:plan.group,spec,documents})
  for (const {id} of plan.documents[0].edits) {
    assert.throws(recover,/待审/)
    doc.decide({version:doc.state().version,ids:[id],decision:'accept'})
  }
  const restored=recover()
  assert.deepEqual(restored,plan)
  assert.equal(verifyReceipts(root,restored,{home}),'accepted')
})

function fixture() {
  const scope='folder',author=randomUUID(),authorHash=digest(author),group=randomUUID()
  const names=['skills/forma/SKILL.md','docs/engineering/证据.md']
  const review={expected:'修改对应文档',findings:'已核对'}
  const spec={feature:'测试恢复',requests:['私密原话'],cases:[{action:'打开',expected:'可查看'}],decisions:[
    {id:'skill',title:'用法',review,index:{summary:'规则',status:'现行',key:'rule',source:names[0]},
      evidence:'已实测',contribution:{summary:'验证',key:'proof',decision:'rule',evidence:names[1]}},
    {id:'another',title:'其他',review,index:false}
  ]}
  const documents=[
    {name:names[0],edits:[{decision:'skill',before:'甲',after:'壹'},{decision:'skill',before:'乙',after:'贰'},
      {decision:'another',before:'丙',after:'叁'}]},
    {name:names[1],decision:'skill',edits:[{before:'原文',after:'正式稿'}]}
  ]
  const baseline=new Map([[names[0],file('\ufeff甲\r\n乙丙')],[names[1],file('原文')],
    [contributionPath,file(contributionHeader+'\n')]])
  const current=new Map([[names[0],file('\ufeff壹\r\n贰叁')],[names[1],file('正式稿')]])
  const plan=documents.map(entry=>({items:entry.edits.map(edit=>({...edit,author,id:randomUUID()}))}))
  attachSpec(structuredClone(spec),documents,plan,group,scope)
  const originals=plan.map(({items},i)=>({document:names[i],version:'v1',pendingEdits:items,text:['甲\n乙丙','原文'][i]}))
  const docs=plan.map(({items},i)=>({document:names[i],version:'v2',pendingEdits:[],text:['壹\n贰叁','正式稿'][i],
    specOrigins:rememberOrigins([],items)}))
  const expected=sealBatch(names,{scope,authorHash,docs:originals},n=>baseline.get(n))
  const recovery={group,spec,documents}
  const recover=()=>recoverBatch(names,{scope,authorHash,docs},n=>baseline.get(n),n=>current.get(n),recovery)
  return {docs,names,recovery,recover,expected,baseline,current}
}

test('原送审稿重放保留逐篇回执和索引预告，接受次序不影响范围，不保存原话或正文',()=>{
  const {docs,recover,expected}=fixture()
  docs[0].specOrigins[0].acceptedIds.reverse()
  expected.documents[0].edits.splice(0,2,...expected.documents[0].edits.slice(0,2).reverse())
  // The normal submission path omits false index hints after planning.
  expected.decisions[1].index=undefined
  const plan=recover()
  assert.deepEqual(plan,expected)
  assert.doesNotMatch(JSON.stringify(plan),/私密原话|甲|壹|正式稿|原文|已核对/)
})

test('拒绝缺少、混杂、失效或与原送审不符的接受凭据',()=>{
  for (const change of [
    o=>o.group=randomUUID(),o=>o.title='替换',o=>o.feature='替换',o=>o.requests.push('伪造'),
    o=>o.stale=true,o=>o.adjustRequested=true,o=>o.caseCount--,o=>o.count--,
    o=>o.acceptedIds.pop(),o=>o.acceptedIds[0]=o.acceptedIds[1],o=>delete o.acceptedIds
  ]) {
    const {docs,recover}=fixture()
    change(docs[0].specOrigins[0])
    assert.throws(recover)
  }
})

test('接受后不能用现稿补登记其他批次、夹带额外变更或省略独立复核',()=>{
  for (const change of [
    ({recovery})=>recovery.documents.pop(),
    ({recovery})=>recovery.documents[0].edits[0].after='改写',
    ({recovery})=>recovery.documents[0].edits[0].decision='another',
    ({recovery})=>recovery.documents[0].create=true,
    ({recovery})=>delete recovery.spec.cases,
    ({recovery})=>delete recovery.spec.decisions[1].review,
    ({recovery})=>recovery.spec.decisions[1].review.open='未定',
    ({docs})=>docs[1].pendingEdits.push({}),
    ({docs})=>docs[0].text='其他正文',
    ({docs})=>docs[0].specOrigins.push(docs[0].specOrigins[0]),
    ({names,baseline})=>baseline.delete(names[0]),
    ({recovery})=>recovery.documents[0].edits[0].pendingId=randomUUID(),
    ({recovery})=>recovery.documents[0].legacyAfters=[],
    ({names,current})=>current.get(names[0]).mode='100755',
    ({names,current})=>current.set(names[0],file('壹\n贰叁')),
    ({names,current,docs})=>{ current.set(names[1],file('附加内容')); docs[1].text='附加内容' }
  ]) {
    const f=fixture()
    change(f)
    assert.throws(f.recover)
  }
})
