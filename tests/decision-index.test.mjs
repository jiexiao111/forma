import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {indexHeader,indexPath} from '../service/decision-index.mjs'
import {Workbench} from '../service/workbench.mjs'

const intro='# 关键决策\n\n',footer='\n## 补充\n\n手写说明。\n'
const initial=intro+indexHeader+'\n'+footer
const review={expected:'保持位置',findings:'独立复核材料'}
const cursor={id:'cursor',title:'光标位置',choice:'默认保留光标',review}
const zoom={id:'zoom',title:'窗口缩放',review,index:{key:'zoom',summary:'缩放后仍显示原句'}}
const create=(name,decision=cursor.id,text='已确认的正文')=>({name,decision,text,create:true})

async function setup(t,table=initial) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'forma-index-')))
  const threadId=randomUUID()
  const bridge={
    async checkOrdinary(id){ assert.equal(id,threadId) },
    async ordinaryProject(){},
    async create(){ return randomUUID() },
    async read(){ return {busy:false,turns:[]} },
    async close(){}
  }
  let app
  const request=(action,body)=>app.fromThread({action,threadId,...body})
  const restart=async()=>{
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
  const text=(name=indexPath)=>readFileSync(path(name),'utf8')
  function write(name,body) {
    mkdirSync(dirname(path(name)),{recursive:true})
    writeFileSync(path(name),body)
  }
  if (table!==null) write(indexPath,table)
  const read=name=>request('read',{scope,name})
  const batch=(documents,decisions=[cursor])=>request('batch',{scope,documents,
    spec:decisions ? {feature:'继续阅读',requests:['私密原话'],decisions} : undefined})
  const page=(op,body)=>app.request(app.current,op,{scope,documentId:app.current.doc.id,...body})
  const listing=async()=>(await page('taskreview')).documents
  async function decide(names,decision='accept') {
    const selection=(await listing()).filter(d=>!names || names.includes(d.name))
      .map(({name,id,version,items})=>({name,id,version,ids:items.map(item=>item.id)}))
    if (names) assert.equal(selection.length,names.length)
    const result=await page('taskdecide',{selection,decision})
    assert.deepEqual(result.failed,[])
    assert.equal(result.processed+result.skipped,selection.reduce((n,d)=>n+d.ids.length,0))
    return result
  }
  return {restart,path,text,write,read,batch,page,listing,decide}
}

test('the project opts in with the index header, never by submitting a SPEC alone',async t=>{
  const {path,text,write,batch,decide}=await setup(t,null)
  await batch([create('甲.md')])
  await decide()
  assert(!existsSync(path(indexPath)))
  write(indexPath,'同名的普通文档')
  await batch([create('乙.md')])
  await decide()
  assert.equal(text(),'同名的普通文档')
  assert.equal(text('乙.md'),'已确认的正文')
})

test('the first index can be accepted with its own source, including across a restart',async t=>{
  const {batch,decide,restart,text}=await setup(t,null)
  const source='docs/product/阅读 (长文).md'
  await batch([create(source),create(indexPath,cursor.id,intro+indexHeader+'\n')])
  assert.equal(text(),'')
  await decide([source])
  assert.equal(text(),'')
  await restart()
  await decide([indexPath])
  assert.match(text(),/\| \d{4}-\d\d-\d\d \| 现行 \| \[默认保留光标\]\(\.\.\/product\/阅读%20%28长文%29.md "/)
  assert.doesNotMatch(text(),/私密原话|独立复核材料/)
})

test('complete decisions independently across files, prefer the scenario and keep other rows',async t=>{
  const {batch,text,restart,decide}=await setup(t)
  await batch([create('README.md'),create('docs/design/阅读.md'),create('缩放.md',zoom.id)],[cursor,zoom])
  assert.equal(text(),initial)
  await decide(['README.md','缩放.md'])
  assert.match(text(),/\[缩放后仍显示原句\]\(\.\.\/\.\.\/缩放.md "zoom"\)/)
  assert(!text().includes(cursor.choice))
  await restart()
  await decide(['docs/design/阅读.md'])
  assert.match(text(),/\[默认保留光标\]\(\.\.\/design\/阅读.md "/)
  assert.equal(text().split(zoom.index.summary).length,2)
  assert(text().startsWith(intro+indexHeader+'\n'))
  assert(text().endsWith(footer))
})

test('single-document acceptance counts each edit once, including after an earlier acceptance changed the version',async t=>{
  const {batch,text,write,read,page}=await setup(t)
  const name='正文.md'
  write(name,'甲\n乙')
  const {version}=await read(name)
  await batch([{name,version,decision:cursor.id,edits:[{before:'甲',after:'甲稿'},{before:'乙',after:'乙稿'}]}])
  const first=await page('select',{name})
  const accept=(state,id)=>page('decide',{version:state.version,ids:[id],decision:'accept'})
  const [a,b]=first.suggestions
  const second=await accept(first,a.id)
  assert.equal(text(),initial)
  assert.equal(text(name),'甲稿\n乙')
  await assert.rejects(accept(second,a.id))
  assert.equal(text(),initial)
  await accept(second,b.id)
  assert.equal(text(name),'甲稿\n乙稿')
  assert.equal(text().split(cursor.choice).length,2)
})

test('conflicts and rejections never complete the other half of a decision',async t=>{
  const {batch,text,write,decide,restart}=await setup(t)
  await batch([create('甲.md'),create('乙.md')])
  write('乙.md','用户的修改')
  assert.equal((await decide()).skipped,1)
  assert.equal(text(),initial)
  await restart()
  await decide(['乙.md'],'reject')
  assert.equal(text('乙.md'),'用户的修改')
  assert.equal(text(),initial)
  await batch([create('丙.md'),create('丁.md')])
  await decide(['丁.md'],'reject')
  await decide(['丙.md'])
  assert.equal(text(),initial)
})

test('explicit opt-out, unresolved choices, wording and unreviewed changes bypass automatic indexing',async t=>{
  const {batch,text,decide}=await setup(t)
  const decisions=[{...cursor,index:false},{...cursor,review:{...review,open:'是否保留？'}},
    {...cursor,title:'润色措辞'},{...cursor,choice:'按钮稍向左移'},{...cursor,review:undefined}]
    .map((d,i)=>({...d,id:'d'+i}))
  await batch(decisions.map(d=>create(d.id+'.md',d.id)),decisions)
  assert.equal((await decide()).processed,decisions.length)
  assert.equal(text(),initial)
})

test('explicit index metadata can only link to a file reviewed under this decision',async t=>{
  const {batch,text,path,write,listing}=await setup(t)
  write('已有.md','既有正文')
  const send=index=>batch([create('甲.md'),create('乙.md',zoom.id)],[{...cursor,index},zoom])
  await assert.rejects(batch([create('未复核.md',zoom.id)],[{...zoom,review:undefined}]),/关键决策/)
  assert(!existsSync(path('未复核.md')))
  for (const change of [{source:'乙.md'},{source:'已有.md'},{source:'../其他.md'},{source:indexPath},{key:zoom.index.key},
    {source:'丢失.md'},{source:'/绝对.md'},{status:'已批准'},{key:'a b'},{summary:'标题|坏行'},{accepted:true}]) {
    await assert.rejects(send({summary:'保留原句',...change}),/SPEC/)
    assert(!existsSync(path('甲.md')))
    assert(!existsSync(path('乙.md')))
  }
  assert.deepEqual(await listing(),[])
  assert.equal(text(),initial)
})

test('an explicit key replaces its own row only and identical decisions are idempotent',async t=>{
  const {batch,text,decide,read}=await setup(t)
  const source='规则.md',key='cursor-rule'
  const item=(summary,status)=>({...cursor,index:{summary,status,source,key}})
  await batch([create('docs/product/规则.md'),create(source),create('缩放.md',zoom.id)],
    [item('保留原位置','现行'),zoom])
  await decide()
  assert.match(text(),/\[保留原位置\]\(\.\.\/\.\.\/规则.md "cursor-rule"\)/)
  const revise=async after=>{
    const {version,text:before}=await read(source)
    await batch([{name:source,version,decision:cursor.id,edits:[{before,after}]}],[item('暂缓恢复位置','暂缓')])
    await decide()
  }
  await revise('调整')
  const updated=text()
  assert(!updated.includes('保留原位置'))
  assert(updated.includes('| 暂缓 | [暂缓恢复位置]'))
  assert(updated.includes(zoom.index.summary))
  await revise('补充依据')
  assert.equal(text(),updated)
})

test('an ordinary continuation invalidates stale index metadata without losing the new draft',async t=>{
  const {batch,read,decide,text}=await setup(t)
  const name='续改.md'
  await batch([create(name,zoom.id)],[zoom])
  const {version,pendingEdits:[old]}=await read(name)
  await batch([{name,version,edits:[{pendingId:old.id,before:old.after,after:'续改稿'}]}],null)
  await decide()
  assert.equal(text(name),'续改稿')
  assert.equal(text(),initial)
})

test('a damaged index warns without overwriting it or rolling back the accepted document',async t=>{
  const {batch,write,text,listing,decide}=await setup(t)
  await batch([create('阅读.md')])
  const damaged=intro+indexHeader+'\n| 手写的残缺行 |\n'
  write(indexPath,damaged)
  const result=await decide()
  assert.equal(result.processed,1)
  assert.match(result.warning,/索引|关键决策/)
  assert.equal(text(),damaged)
  assert.equal(text('阅读.md'),'已确认的正文')
  assert.deepEqual(await listing(),[])
})

test('a malformed table does not block a non-indexing SPEC to repair the table',async t=>{
  const {batch,text,decide,read}=await setup(t,initial.replace(indexHeader,indexHeader+'\n| 错误 |'))
  const {version,text:before}=await read(indexPath)
  await batch([{name:indexPath,version,decision:cursor.id,edits:[{before,after:initial}]}],[{...cursor,index:false}])
  assert.equal((await decide()).warning,undefined)
  assert.equal(text(),initial)
})

test('a read-only table warns in single review and retries once after repair and restart',async t=>{
  const {batch,text,path,page,decide,restart}=await setup(t)
  const name='甲.md'
  await batch([create(name)])
  const {version,suggestions}=await page('select',{name})
  chmodSync(path(indexPath),0o400)
  const state=await page('decide',{version,decision:'accept',ids:[suggestions[0].id]})
  assert.match(state.warning,/索引|关键决策/)
  assert.equal(text(),initial)
  assert.equal(text(name),'已确认的正文')
  chmodSync(path(indexPath),0o600)
  await restart()
  await batch([create('乙.md',zoom.id)],[zoom])
  assert.equal((await decide()).warning,undefined)
  assert.equal(text().split(cursor.choice).length,2)
  assert(text().includes(zoom.index.summary))
})

test('a delayed batch cannot overwrite a newer decision with the same key',async t=>{
  const {batch,text,decide}=await setup(t)
  await batch([create('旧稿.md',zoom.id)],[zoom])
  const newer={...zoom,index:{...zoom.index,summary:'缩放后保持当前段落'}}
  await batch([create('新稿.md',zoom.id)],[newer])
  await decide(['新稿.md'])
  const published=text()
  assert(published.includes(newer.index.summary))
  assert.match((await decide(['旧稿.md'])).warning,/索引|关键决策/)
  assert.equal(text(),published)
  assert.equal(text('旧稿.md'),'已确认的正文')
  await batch([create('普通.md',undefined,'普通稿')],[{...cursor,index:false}])
  assert.equal((await decide()).warning,undefined)
})

test('editing an already accepted source before the final acceptance prevents stale publication',async t=>{
  const {batch,text,write,decide}=await setup(t)
  await batch([create('甲.md'),create('乙.md')])
  await decide(['甲.md'])
  write('甲.md','手动更新')
  assert.match((await decide(['乙.md'])).warning,/索引|关键决策/)
  assert.equal(text(),initial)
  assert.equal(text('甲.md'),'手动更新')
  assert.equal(text('乙.md'),'已确认的正文')
})

test('accepting another decision while the first template is only partially accepted preserves both',async t=>{
  const {batch,decide,restart,text}=await setup(t,null)
  await batch([create(indexPath,cursor.id,initial),create('光标.md'),create('缩放.md',zoom.id)],[cursor,zoom])
  await decide([indexPath])
  await decide(['缩放.md'])
  assert(text().includes(zoom.index.summary))
  await restart()
  assert.equal((await decide(['光标.md'])).warning,undefined)
  assert(text().includes(cursor.choice))
  assert(text().includes(zoom.index.summary))
})

test('automatic classification avoids quoted requests, private paths and passwords',async t=>{
  const {batch,decide,text}=await setup(t)
  const choices=['默认采用私密原话','默认使用 /Users/you/草稿','必须保留密码','暂缓修改默认项']
  const decisions=choices.map((choice,i)=>({...cursor,choice,id:'d'+i}))
  await batch(decisions.map(d=>create(d.id+'.md',d.id)),decisions)
  await decide()
  assert.equal(text(),initial)
})

test('same feature and local ID in two scenarios do not overwrite each other',async t=>{
  const {batch,decide,text}=await setup(t)
  await batch([create('甲.md')])
  await decide()
  await batch([create('乙.md')])
  await decide()
  assert.match(text(),/甲\.md "/)
  assert.match(text(),/乙\.md "/)
})
