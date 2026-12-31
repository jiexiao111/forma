// Local host costs only. No Codex process, model, RPC or installed workspace.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workbench} from '../service/workbench.mjs'
import {readNamedDocuments,submitDocuments} from '../service/agent-documents.mjs'
import {prepareBatch} from './readonly-batch.mjs'

const names=['原稿.md','子/原稿.md'],draft='新稿.md',current='当前.md'
const changes=['改一','改二','新稿'].map((after,i)=>({slot:i+1,before:i===2?'':'原文',after}))
const targets=[...names.map(name=>({name})),{name:draft,create:true}]
const now=()=>performance.now()

function fill(folder,size,layout) {
  fs.mkdirSync(join(folder,'子'),{recursive:true})
  for (const file of [current,...names]) fs.writeFileSync(join(folder,file),'原文')
  const text='x'.repeat(1024)
  for (let i=0;i<size-3;i++) {
    const dir=layout==='flat'?folder:join(folder,'group-'+Math.floor(i/100))
    if (i%100===0) fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(join(dir,i+'.md'),text)
  }
}

async function sample(folder,kind) {
  const threadId=randomUUID(),id=randomUUID()
  const bridge={async create(){return threadId},async read(){return {busy:false,turns:[]}},async close(){}}
  const home=join(folder,'..','profile-'+threadId)
  const start=now()
  const app=new Workbench({home,bridge})
  try {
    const doc=app.library.open({path:join(folder,current)})
    app.library.select(doc,{folder,activeId:doc.id,members:[doc.id]})
    const view=app.view(doc),{workspace}=view
    await app.connect(view,'new',{kind,project:undefined})
    app.present(view,true,1)
    const ready=now()-start
    assert.equal(view.task.data.current,threadId)
    assert.equal(app.library.index.length,1)

    const begin=now()
    let collect
    if (kind==='readonly') {
      const batch=prepareBatch(view,targets)
      batch.bind(threadId,id)
      const turn={id,text:JSON.stringify({ticket:batch.ticket,changes})}
      collect=()=>batch.collect({threadId,turn,verified:true})
    } else {
      const docs=readNamedDocuments(workspace,names,threadId)
      const entries=docs.map(({document:name,version},i)=>({
        name,version,edits:[{before:changes[i].before,after:changes[i].after}]
      }))
      entries.push({name:draft,create:true,text:changes[2].after})
      collect=()=>submitDocuments(workspace,entries,[],threadId)
    }
    const prepared=now()
    const result=collect()
    const end=now()
    assert.deepEqual(result.documents.map(d=>d.added),[1,1,1])
    assert.equal(app.library.index.length,4)

    const documentId=doc.id
    const review=()=>app.request(view,'taskreview',{documentId})
    const {scope,documents}=await review()
    const check=()=>{
      assert.equal(app.current,view)
      assert.equal(view.doc.id,documentId)
      assert.equal(view.task.data.current,threadId)
      for (const file of [current,...names,draft]) {
        assert.equal(fs.readFileSync(join(folder,file),'utf8'),file===draft?'':'原文')
      }
    }
    check()
    assert.equal(documents.length,3)
    const selection=documents.map(({id,name,version,items})=>{
      assert.equal(items.length,1)
      assert.equal(items[0].after,changes[targets.findIndex(t=>t.name===name)].after)
      return {id,name,version,ids:[items[0].id]}
    })
    assert.deepEqual(await app.request(view,'taskdecide',{documentId,scope,selection,decision:'reject'}),
      {processed:3,skipped:0,failed:[]})
    assert.deepEqual((await review()).documents,[])
    check()
    fs.unlinkSync(join(folder,draft))
    return {ready,prepare:prepared-begin,collect:end-prepared,total:end-begin}
  } finally { await app.close() }
}

function summarize(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(key=>{
    const values=rows.map(r=>r[key]).sort((a,b)=>a-b)
    return [key,[values[0],values[(values.length-1)/2],values.at(-1)].map(n=>+n.toFixed(2))]
  }))
}

console.log('Local host ms [min, median, max], 1 warmup + 9 samples per mode, one indexed file before each batch')
for (const layout of ['grouped','flat']) for (const size of [1000,10000]) {
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'forma-readonly-')))
  try {
    const folder=join(root,'task'),rows={readonly:[],ordinary:[]}
    fill(folder,size,layout)
    for (let i=0;i<=9;i++) {
      const order=Object.keys(rows)
      for (const kind of i%2?order:order.reverse()) {
        const costs=await sample(folder,kind)
        if (i) rows[kind].push(costs)
      }
    }
    for (const [kind,data] of Object.entries(rows)) console.log(JSON.stringify({layout,size,kind,...summarize(data)}))
  } finally { fs.rmSync(root,{recursive:true,force:true}) }
}
