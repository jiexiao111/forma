import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {indexHeader,indexPath,parseIndex} from '../service/decision-index.mjs'
import {contributionHeader,contributionPath,parseContributions} from '../service/contribution-index.mjs'
import {Workbench} from '../service/workbench.mjs'

const decisionTable='# 关键决策\n\n'+indexHeader+'\n'
const footer='\n## 说明\n\n保留手写说明。\n'
const deliveryTable='# 技术贡献\n\n'+contributionHeader+'\n'+footer
const create=(name,decision,text)=>({name,decision,text,create:true})
const source='docs/product/阅读.md',proof='docs/engineering/开发与测试/缩放 复验.md'
const review={expected:'缩放后仍在同一句',findings:'独立复核摘录'}
const zoom={
  id:'zoom',title:'缩放定位',review,evidence:'两种窗口完成实测，内部材料',
  index:{key:'reading',summary:'缩放后保留原句',source},
  contribution:{key:'anchor',summary:'按字符定位，窗口缩窄后仍能看到原句'}
}
const pages=[create(source,zoom.id,'缩放时保留原句'),create(proof,zoom.id,'两种窗口缩放后均可读到原句。')]
const other={
  id:'view',title:'预览',review:{expected:'保留原稿',findings:'已查预览材料'},evidence:'已验证两级返回',
  index:{key:'link',source:'docs/product/查阅.md',summary:'链接页内预览'},
  contribution:{key:'preview',summary:'保留预览路径，连续查阅后逐级返回',evidence:'docs/engineering/预览.md'}
}
const more=[create(other.index.source,other.id,'在页内查阅'),create(other.contribution.evidence,other.id,'两级预览返回原稿。')]

// Exercise the real task scope, selection and persisted records without a live Codex connection.
async function setup(t,{decisions=true,contributions=true}={}) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-contribution-'))),threadId=randomUUID()
  const bridge={
    async checkOrdinary(id){ assert.equal(id,threadId) },async ordinaryProject(){},async create(){ return randomUUID() },
    async read(){ return {busy:false,turns:[]} },async close(){}
  }
  let app
  const request=(action,body)=>app.fromThread({action,threadId,...body})
  async function restart() {
    const first=!app
    await app?.close()
    app=new Workbench({home,bridge})
    if (first) app.library.newDocument(threadId)
    await request('open')
  }
  t.after(async()=>{ await app?.close(); rmSync(home,{recursive:true,force:true}) })
  await restart()
  const {scope}=await request('documents'),folder=app.current.workspace.folder
  const path=name=>join(folder,name)
  const text=(name=contributionPath)=>readFileSync(path(name),'utf8')
  function write(name,body) {
    mkdirSync(dirname(path(name)),{recursive:true})
    writeFileSync(path(name),body)
  }
  if (decisions) write(indexPath,decisionTable)
  if (contributions) write(contributionPath,deliveryTable)
  const read=name=>request('read',{scope,name})
  const batch=(documents=pages,items=[zoom])=>request('batch',{scope,documents,
    spec:items ? {feature:'继续阅读',requests:['私密原话'],decisions:items} : undefined})
  const page=(op,body)=>app.request(app.current,op,{scope,documentId:app.current.doc.id,...body})
  const listing=async()=>(await page('taskreview')).documents
  async function decide(names,decision='accept') {
    const selection=(await listing()).filter(d=>!names || names.includes(d.name))
      .map(({name,id,version,items})=>({name,id,version,ids:items.map(s=>s.id)}))
    if (names) assert.equal(selection.length,names.length)
    const result=await page('taskdecide',{selection,decision})
    assert.deepEqual(result.failed,[])
    assert.equal(result.processed+result.skipped,selection.reduce((n,d)=>n+d.ids.length,0))
    return result
  }
  const entries=()=>parseContributions(text()).entries
  return {batch,decide,entries,listing,page,path,read,restart,text,write}
}

test('delivery preview binds the unique engineering page and publishes only the public summary and sources',async t=>{
  const {batch,decide,entries,listing,read,text}=await setup(t)
  await batch()
  const pending=await listing()
  assert.equal(pending.length,2)
  for (const {items:[{spec}]} of pending) {
    assert.equal(spec.contribution.evidence,proof)
    assert.equal(spec.contribution.summary,zoom.contribution.summary)
    assert.equal(spec.contribution.decision,'reading')
  }
  assert.equal((await read(proof)).pendingEdits[0].spec.contribution.evidence,proof)
  assert.equal(text(),deliveryTable)
  assert.equal((await decide()).warning,undefined)
  assert.equal(entries().size,1)
  const row=entries().get('anchor')
  assert.equal(row.summary,zoom.contribution.summary)
  assert.equal(row.evidence,proof)
  assert.equal(row.decision,'reading')
  assert.equal(row.git,'自动')
  assert(text().includes('../product/阅读.md'))
  assert(text().includes('../engineering/开发与测试/缩放%20复验.md'))
  assert(text().endsWith(footer))
  assert.doesNotMatch(text(),/私密原话|内部材料|独立复核摘录/)
  assert(parseIndex(text(indexPath)).rows.has('reading'))
})

test('each contribution requires only its own full decision, including across restart',async t=>{
  const {batch,decide,entries,restart}=await setup(t)
  await batch([...pages,...more],[zoom,other])
  await decide([source,...more.map(p=>p.name)])
  assert.deepEqual([...entries().keys()],['preview'])
  await restart()
  await decide([proof])
  assert.deepEqual([...entries().keys()].sort(),['anchor','preview'])
})

test('two changes to one evidence page resolve to one source, including single-page review',async t=>{
  const {batch,decide,entries,listing,page,read,write}=await setup(t)
  write(proof,'步骤\n结果')
  const {version}=await read(proof)
  await batch([pages[0],{name:proof,version,decision:zoom.id,edits:[
    {before:'步骤',after:'缩小窗口'},{before:'结果',after:'原句仍可见'}
  ]}],[{...zoom,contribution:{summary:zoom.contribution.summary}}])
  const {contribution}=(await listing())[0].items[0].spec
  assert(contribution.key)
  await decide([source])
  let directoryKey='root'
  for (const dir of proof.split('/').slice(0,-1)) {
    const menu=await page('documents',{directoryKey})
    directoryKey=menu.directories.find(d=>d.name===dir).key
  }
  const selected=await page('select',{name:proof.split('/').at(-1),directoryKey})
  const [first,last]=selected.suggestions
  const accept=(state,id)=>page('decide',{decision:'accept',version:state.version,ids:[id]})
  const updated=await accept(selected,first.id)
  assert.equal(entries().size,0)
  await accept(updated,last.id)
  assert.equal(entries().get(contribution.key).evidence,proof)
})

test('accepting both new templates in the same submission does not publish pending delivery claims',async t=>{
  const {batch,decide,entries,text,restart}=await setup(t,{decisions:false,contributions:false})
  await batch([...pages,create(indexPath,zoom.id,decisionTable),create(contributionPath,zoom.id,deliveryTable)])
  assert.equal(text(),'')
  await decide([source,contributionPath,indexPath])
  assert.equal(text(),deliveryTable)
  await restart()
  assert.equal((await decide([proof])).warning,undefined)
  assert(entries().has('anchor'))
  assert(parseIndex(text(indexPath)).rows.has('reading'))
})

test('pending templates on separate decisions survive the other decision writing their tables first',async t=>{
  const {batch,decide,entries,restart,text}=await setup(t,{decisions:false,contributions:false})
  await batch([...pages,...more,create(indexPath,zoom.id,decisionTable),
    create(contributionPath,other.id,deliveryTable)],[zoom,other])
  await decide([indexPath,contributionPath,...more.map(p=>p.name)])
  assert.deepEqual([...entries().keys()],['preview'])
  await restart()
  assert.equal((await decide()).warning,undefined)
  assert.deepEqual([...entries().keys()].sort(),['anchor','preview'])
  assert.equal(parseIndex(text(indexPath)).rows.size,2)
})

test('the contribution table is opt-in independently of the existing decision index',async t=>{
  const {batch,decide,path,text,write}=await setup(t,{contributions:false})
  await batch()
  await decide()
  assert(!existsSync(path(contributionPath)))
  assert(parseIndex(text(indexPath)).rows.has('reading'))
  write(contributionPath,'同名手写说明')
  await batch(more,[other])
  await decide()
  assert.equal(text(),'同名手写说明')
  assert(parseIndex(text(indexPath)).rows.has('link'))
})

test('new engineering evidence may reference a previously confirmed decision without rewriting that decision',async t=>{
  const {batch,decide,entries,text}=await setup(t)
  await batch([pages[0]],[{...zoom,contribution:false}])
  await decide()
  const original=text(indexPath)
  assert.equal(text(),deliveryTable)
  const delivered={...zoom,index:false,contribution:{...zoom.contribution,decision:'reading'}}
  await batch([pages[1]],[delivered])
  await decide()
  assert.equal(entries().get('anchor').decision,'reading')
  assert.equal(text(indexPath),original)
})

test('changing just the linked original invalidates new evidence even with an unchanged decision table',async t=>{
  const {batch,decide,text,write,restart}=await setup(t)
  await batch([pages[0]],[{...zoom,contribution:false}])
  await decide()
  const original=text(indexPath)
  await batch([pages[1]],[{...zoom,index:false,contribution:{...zoom.contribution,decision:'reading'}}])
  write(source,'缩放后回到开头。')
  await restart()
  assert.match((await decide()).warning,/重新复核/)
  assert.equal(text(),deliveryTable)
  assert.equal(text(indexPath),original)
  assert.equal(text(proof),pages[1].text)
})

test('changing a referenced decision before accepting new evidence invalidates that link',async t=>{
  const {batch,decide,text,write}=await setup(t)
  await batch([pages[0]],[{...zoom,contribution:false}])
  await decide()
  await batch([pages[1]],[{...zoom,index:false,contribution:{...zoom.contribution,decision:'reading'}}])
  const changed=text(indexPath).replace(zoom.index.summary,'缩放后跳到下一段')
  write(indexPath,changed)
  assert.match((await decide()).warning,/贡献|索引/)
  assert.equal(text(),deliveryTable)
  assert.equal(text(indexPath),changed)
})

test('a missing historical decision source cannot authorize new contributions or erase old links and Git evidence',async t=>{
  const {batch,decide,entries,path,text,write}=await setup(t)
  await batch()
  await decide()
  const history=text().replace(' | 自动 |',' | abcdef0 |')
  write(contributionPath,history)
  const decisions=text(indexPath)
  const laterProof='docs/engineering/缩放复测.md'
  const later={...zoom,index:false,contribution:{key:'restore',decision:'reading',summary:'恢复布局时保持原句'}}
  await batch([create(laterProof,zoom.id,'恢复布局后第一行仍是原句')],[later])
  unlinkSync(path(source))
  const result=await decide()
  assert.equal(result.processed,1)
  assert.match(result.warning,/贡献|索引|决策/)
  assert.equal(text(laterProof),'恢复布局后第一行仍是原句')
  assert.equal(text(indexPath),decisions)
  assert.equal(text(),history)
  assert.equal(entries().get('anchor').git,'abcdef0')
  assert.equal(entries().get('anchor').source,source)
})

test('a missing decision source does not block unrelated work in the same batch',async t=>{
  const {batch,decide,entries,path,text,write}=await setup(t)
  await batch([pages[0]],[{...zoom,contribution:false}])
  await decide()
  const delivered={...zoom,index:false,contribution:{...zoom.contribution,decision:'reading'}}
  await batch([pages[1],...more],[delivered,other])
  unlinkSync(path(source))
  const result=await decide()
  assert.equal(result.processed,3)
  assert.match(result.warning,/贡献|索引|决策/)
  assert.deepEqual([...entries().keys()],['preview'])
  assert.equal(entries().get('preview').evidence,other.contribution.evidence)
  write(source,pages[0].text)
  await batch([create('辅助.md',undefined,'独立改动')],null)
  await decide()
  assert.deepEqual([...entries().keys()].sort(),['anchor','preview'])
  assert.equal(text().split(other.contribution.summary).length,2)
})

test('rejecting one part or skipping conflicting evidence prevents publication',async t=>{
  const {batch,decide,text,write}=await setup(t)
  await batch([...pages,...more],[zoom,other])
  await decide([source],'reject')
  write(other.contribution.evidence,'作者新写的保留内容')
  assert.equal((await decide()).skipped,1)
  assert.equal(text(proof),pages[1].text)
  assert.equal(text(other.contribution.evidence),'作者新写的保留内容')
  assert.equal(text(),deliveryTable)
  await decide([other.contribution.evidence],'reject')
  assert.equal(text(),deliveryTable)
})

test('changed evidence cannot complete a stale delivery after acceptance of its last part',async t=>{
  const {batch,decide,text,write}=await setup(t)
  await batch()
  await decide([proof])
  write(proof,'已更正原先的验证结论')
  await decide([source])
  assert.equal(text(source),pages[0].text)
  assert.equal(text(),deliveryTable)
})

test('ordinary continuation cannot reuse an old independent review as evidence of delivery',async t=>{
  const {batch,decide,read,text}=await setup(t)
  await batch()
  const {version,pendingEdits:[old]}=await read(proof)
  await batch([{name:proof,version,edits:[{pendingId:old.id,before:old.after,after:'更正实测内容'}]}],null)
  await decide()
  assert.equal(text(proof),'更正实测内容')
  assert.equal(text(),deliveryTable)
})

test('a write failure leaves originals accepted, then one retry restores the missing row without duplicates',async t=>{
  const {batch,decide,entries,path,restart,text,listing}=await setup(t)
  await batch()
  chmodSync(path(contributionPath),0o400)
  const result=await decide()
  assert.match(result.warning,/索引|贡献/)
  assert.equal(text(),deliveryTable)
  assert.deepEqual(await listing(),[])
  for (const p of pages) assert.equal(text(p.name),p.text)
  chmodSync(path(contributionPath),0o600)
  await restart()
  await batch(more,[other])
  assert.equal((await decide()).warning,undefined)
  assert.equal(entries().size,2)
  assert.equal(text().split(zoom.contribution.summary).length,2)
  assert.equal(text(indexPath).split(zoom.index.summary).length,2)
})

test('unverified, undecided, forged and cross-decision claims fail before reserving any page',async t=>{
  const {batch,listing,path,text}=await setup(t)
  const claim=changes=>({...zoom,contribution:{...zoom.contribution,...changes}})
  const invalid=[
    {...zoom,review:undefined},{...zoom,review:{...review,open:'待判断'}},{...zoom,evidence:undefined},
    {...claim({decision:'unknown'}),index:false},
    {...zoom,index:{...zoom.index,status:'暂缓'}},
    claim({decision:other.index.key}),claim({key:other.contribution.key}),
    claim({summary:'测试位置 /Users/private/样例'}),claim({summary:'验证\n伪造一行'}),
    claim({git:'abcdef0'}),claim({summary:'伪造 | 链接'}),claim({summary:'文'.repeat(81)}),
    claim({evidence:source}),claim({evidence:'../验证.md'}),claim({evidence:other.contribution.evidence})
  ]
  for (const item of invalid) {
    await assert.rejects(batch([...pages,...more],[item,other]),/SPEC|贡献/)
    assert(!existsSync(path(source)))
    assert(!existsSync(path(proof)))
  }
  assert.deepEqual(await listing(),[])
  assert.equal(text(),deliveryTable)
  assert.equal(text(indexPath),decisionTable)
})

test('percentage claims need the exact metric in the same evidence, never a partial numeric match',async t=>{
  const {batch,decide,entries,path}=await setup(t)
  const claim=(summary,evidence=zoom.evidence)=>({...zoom,evidence,contribution:{...zoom.contribution,summary}})
  for (const item of [claim('节省 30%'),claim('节省 30 %'),claim('节省 ３０％'),
    claim('节省 30%','实测 130%'),claim('节省 30.5％','实测 30％'),
    claim('宽屏节省 30%，窄屏节省 60%','实测宽屏节省 30%')]) {
    await assert.rejects(batch(pages,[item]),/百分比|贡献/)
    assert(!existsSync(path(source)))
  }
  const measured='测试样例中节省 30.5%'
  await batch([pages[0],create(proof,zoom.id,measured)],[claim(measured,measured)])
  await decide()
  assert.equal(entries().get('anchor').summary,measured)
})
