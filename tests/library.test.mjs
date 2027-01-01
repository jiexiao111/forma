import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { Library } from '../service/library.mjs'
import { revision, decode, reviewItems } from '../service/review.mjs'

const start = '# 试稿\n\n请你把这个文件打开看一下。\n\n第三段保留。\n'
const initial = start.split('\n\n')[1]
const improved = '请打开文件查看。'
function dir(t) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'forma-library-')))
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}))
  return folder
}
function fileDoc(t, text=start) {
  const lib=new Library(dir(t))
  const doc=lib.newDocument()
  doc.attach('test')
  doc.save({text,version:doc.state().version})
  return {lib,doc}
}
const fromDisk=doc=>fs.readFileSync(doc.path,'utf8')
function turn(doc,before=initial,after=improved,id='one',base=start) {
  return {id,text:'请在工作台中审阅。\n\n```diff\n@@ '+revision(doc.id,base)+' @@\n-'+before.replaceAll('\n','\n-')+'\n+'+after.replaceAll('\n','\n+')+'\n```'}
}
function decide(doc,decision='accept',extra={}) {
  const {version,suggestions}=doc.state()
  return doc.decide({ids:suggestions.map(s=>s.id),decision,version,...extra})
}

test('drafts are unique, standard Markdown, and reopen under the same id',t=>{
  const {doc,lib}=fileDoc(t)
  const other=lib.newDocument()
  assert.notEqual(doc.path,other.path)
  assert.equal(fromDisk(other),'')
  assert.equal(lib.list().drafts.length,2)
  assert.equal(new Library(lib.home).open({path:doc.path}).id,doc.id)
  assert.equal(lib.open({docId:doc.id}).state().text,start)
  assert.equal(fromDisk(doc),start)
  assert(!fs.readFileSync(path.join(doc.cwd,'current.md'),'utf8').includes(doc.path))
})
test('Codex output is pending until accepted, cannot replay or auto-save via polling',t=>{
  const {doc}=fileDoc(t)
  const edit=turn(doc)
  doc.collect('test',[edit,edit])
  assert.equal(doc.state().suggestions.length,1)
  assert.equal(fromDisk(doc),start)
  const state=doc.state()
  decide(doc)
  assert.equal(fromDisk(doc),start.replace(initial,improved))
  doc.collect('test',[edit])
  assert.deepEqual(doc.state().suggestions,[])
  assert.throws(()=>doc.decide({ids:[state.suggestions[0].id],version:state.version,decision:'accept'}))
})
test('a rejected suggestion stays rejected after process restart and switching sessions',t=>{
  const {doc,lib}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  doc.attach('other')
  const reopened=new Library(lib.home).open({path:doc.path})
  assert.equal(reopened.data.current,'other')
  assert.equal(reopened.state().suggestions.length,1)
  decide(reopened,'reject')
  const again=new Library(lib.home).open({path:doc.path})
  again.collect('test',[turn(doc)])
  assert.equal(again.state().suggestions.length,0)
  assert.equal(fromDisk(again),start)
})
test('concurrent edits elsewhere survive a late reply and acceptance',t=>{
  const {doc}=fileDoc(t)
  const current='前言 😀\n\n'+start.replace('第三段保留','第三段手写')
  doc.save({version:doc.state().version,text:current})
  doc.collect('test',[turn(doc)])
  const s=doc.state().suggestions[0]
  assert.equal(current.slice(s.start,s.end),initial)
  decide(doc)
  assert.equal(fromDisk(doc),current.replace(initial,improved))
})
test('long idle polling retains the review base but still detects byte-only and equal-size external changes',t=>{
  const text=start+'长文。\n\n'.repeat(20_000)
  const {doc}=fileDoc(t,text)
  doc.collect('test',[turn(doc,initial,improved,'one',text)])
  const first=doc.state()
  const key=doc.synced
  const persist=t.mock.method(doc,'persist')
  for (let i=0;i<10;i++) assert.deepEqual(doc.state(),first)
  fs.writeFileSync(doc.path,'\uFEFF'+text.replaceAll('\n','\r\n'))
  const same=doc.state()
  assert.notEqual(same.version,first.version)
  assert.equal(same.text,text)
  assert.equal(doc.synced,key)
  assert.deepEqual(same.suggestions,first.suggestions)
  assert.equal(persist.mock.callCount(),0)
  assert.throws(()=>doc.save({version:first.version,text:'续写'}),{status:409})
  const changed=fromDisk(doc).replace('打开','改写')
  fs.writeFileSync(doc.path,changed)
  const external=doc.state()
  assert.notEqual(external.version,same.version)
  assert.notEqual(doc.synced,key)
  assert.equal(external.suggestions[0].id,first.suggestions[0].id)
  assert(external.suggestions[0].conflict)
  assert.equal(fromDisk(doc),changed)
})
test('overlapping edits require individual confirmation and current version',t=>{
  const {doc}=fileDoc(t)
  const current=start.replace(initial,'我来改第一段。')
  doc.save({version:doc.state().version,text:current})
  doc.collect('test',[turn(doc)])
  const s=doc.state().suggestions[0]
  assert(s.conflict)
  assert.equal(s.current,'我来改第一段。')
  assert.throws(()=>decide(doc))
  assert.equal(fromDisk(doc),current)
  decide(doc,'accept',{confirmConflict:true})
  assert.equal(fromDisk(doc),start.replace(initial,improved))
})
test('missing targets and duplicated paragraphs never allow blind overwrite',t=>{
  const {doc}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  for (const text of [start.replace(initial,''),start+initial]){
    fs.writeFileSync(doc.path,text)
    assert.throws(()=>decide(doc,'accept',{confirmConflict:true}))
    assert.equal(fromDisk(doc),text)
  }
})
test('agent can propose initial text for an empty document',t=>{
  const {doc}=fileDoc(t,'')
  doc.collect('test',[turn(doc,'','# 小标题\n\n第一句。','intro','')])
  assert.equal(fromDisk(doc),'')
  decide(doc)
  assert.equal(fromDisk(doc),'# 小标题\n\n第一句。')
})
test('identical text in another document cannot capture an old reply',t=>{
  const {doc,lib}=fileDoc(t)
  const b=lib.newDocument()
  b.save({text:start,version:b.state().version})
  b.attach('session-b')
  b.collect('test',[turn(doc)])
  b.collect('session-b',[turn(doc)])
  assert.equal(b.state().suggestions.length,0)
  assert.equal(fromDisk(b),start)
})
test('reject malformed suggestions, ambiguous sources and duplicate ranges',t=>{
  const {doc}=fileDoc(t)
  const one=turn(doc).text
  assert.throws(()=>decode(one+one,doc.sources,'x'))
  assert.throws(()=>decode(one.replace(initial,'虚构段落'),doc.sources,'x'))
  assert.throws(()=>decode(one.replace('+'+improved,'错误'),doc.sources,'x'))
  assert.deepEqual(decode('普通交流。',doc.sources,'x'),[])
  assert.equal(fromDisk(doc),start)
})
test('apply two independent changes without offset drift',t=>{
  const {doc}=fileDoc(t)
  doc.collect('test',[turn(doc),turn(doc,'第三段保留。','第三段也改好了。','two')])
  decide(doc)
  assert.equal(fromDisk(doc),start.replace(initial,improved).replace('第三段保留。','第三段也改好了。'))
})
test('external saves block stale writes including stale approvals, even with force',t=>{
  const {doc}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  const {version,suggestions}=doc.state()
  fs.writeFileSync(doc.path,'外部修改')
  assert.throws(()=>doc.save({version,text:'过时写入',force:true}),{status:409})
  assert.throws(()=>doc.decide({version,ids:[suggestions[0].id],decision:'accept',confirmConflict:true}),{status:409})
  assert.equal(fromDisk(doc),'外部修改')
})
test('an unavailable review record blocks acceptance before replacing Markdown',t=>{
  const {doc,lib}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  const before=doc.state()
  t.mock.method(doc,'persist',()=>{throw Error('记录无法写入')},{times:1})
  assert.throws(()=>decide(doc),/记录无法写入/)
  assert.equal(fromDisk(doc),start)
  assert.deepEqual(new Library(lib.home).open({path:doc.path}).state(),before)
  decide(doc)
  assert.equal(fromDisk(doc),start.replace(initial,improved))
})

test('a later external save cannot take the receipt of an accepted edit',t=>{
  const {doc,lib}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  const pending=doc.data.pending[0],external='外部手写版本'
  const sync=doc.sync.bind(doc)
  t.mock.method(doc,'sync',(...args)=>{
    if (fromDisk(doc)===start.replace(initial,improved)) fs.writeFileSync(doc.path,external)
    return sync(...args)
  })
  assert.throws(()=>decide(doc),{status:409})
  const fresh=new Library(lib.home).open({path:doc.path})
  assert.equal(fromDisk(fresh),external)
  assert.deepEqual(fresh.data.pending,[pending])
  assert.equal(fresh.state().suggestions[0].conflict,true)
})

test('another file with the same bytes cannot finish an interrupted acceptance',t=>{
  const {doc,lib}=fileDoc(t)
  doc.collect('test',[turn(doc)])
  const pending=doc.data.pending.slice()
  const persist=doc.persist.bind(doc)
  t.mock.method(doc,'persist',()=>{
    if (!doc.data.pending.length) throw Error('记录无法写入')
    persist()
  })
  assert.throws(()=>decide(doc),/正文已写入.*刷新/)
  const replacement=doc.path+'.other'
  fs.copyFileSync(doc.path,replacement)
  fs.renameSync(replacement,doc.path)
  const fresh=new Library(lib.home).open({path:doc.path})
  assert.equal(fromDisk(fresh),start.replace(initial,improved))
  assert.deepEqual(fresh.data.pending,pending)
  assert.equal(fresh.data.accepting,undefined)
})

test('a failed working copy refresh retries the same revision on the next read',t=>{
  const {doc}=fileDoc(t)
  const text='外部新稿'
  fs.writeFileSync(doc.path,text)
  t.mock.method(doc,'persist',()=>{throw Error('记录无法写入')},{times:1})
  assert.throws(()=>doc.state(),/记录无法写入/)
  assert.equal(doc.state().text,text)
  const stored=JSON.parse(fs.readFileSync(doc.metadata,'utf8'))
  assert.equal(new Map(stored.sources).get(doc.synced),text)
})
test('BOM, CRLF, file permissions and final newline are preserved',t=>{
  const {doc}=fileDoc(t)
  fs.writeFileSync(doc.path,'\uFEFF'+start.replaceAll('\n','\r\n'))
  fs.chmodSync(doc.path,0o640)
  const st=doc.state()
  assert.equal(st.text,start)
  doc.save({version:st.version,text:start+'末尾'})
  assert.equal(fromDisk(doc),'\uFEFF'+start.replaceAll('\n','\r\n')+'末尾')
  assert.equal(fs.statSync(doc.path).mode&0o777,0o640)
})
test('a valid replacement character survives polling while invalid UTF-8 blocks reading and saving',t=>{
  const {doc}=fileDoc(t,'正文\uFFFD😀')
  const state=doc.state()
  assert.equal(state.text,'正文\uFFFD😀')
  for (const invalid of [Buffer.from([0xe4,0xb8]),Buffer.from([0xed,0xa0,0x80])]) {
    fs.writeFileSync(doc.path,invalid)
    assert.throws(()=>doc.state(),/有效的 UTF-8/)
    assert.throws(()=>doc.save(state),/有效的 UTF-8/)
    assert.deepEqual(fs.readFileSync(doc.path),invalid)
  }
})
test('missing files, binary files and redirected paths are not overwritten',t=>{
  const {doc,lib}=fileDoc(t)
  const original=doc.state()
  fs.unlinkSync(doc.path)
  assert.throws(()=>doc.save(original),{status:404})
  const other=lib.newDocument()
  fs.symlinkSync(other.path,doc.path)
  assert.throws(()=>doc.save(original))
  assert.equal(fromDisk(other),'')
  fs.writeFileSync(other.path,Buffer.from([0xff,0x00]))
  assert.throws(()=>lib.open({path:other.path}))
  assert.throws(()=>lib.open({path:doc.cwd+'/current.md'}))
  assert.throws(()=>lib.open({path:doc.cwd+'/file.txt'}))
})

test('review preserves arrival order and independent winners across adjacent ranges',()=>{
  const text='甲乙丙丁戊己庚辛'
  const pending=[[4,6],[0,4],[2,4],[6,6],[0,2],[6,7],[7,8]].map(([offset,end],i)=>({
    id:String(i),key:'base',offset,before:text.slice(offset,end),after:'新'
  }))
  const items=reviewItems(pending,new Map([['base',text]]),text)
  assert.deepEqual(items.map(s=>s.id),pending.map(c=>c.id))
  assert.deepEqual(items.map(s=>s.conflict),[false,true,true,true,true,true,false])
  assert.deepEqual(items[4].olderIds,['1'])
  assert.deepEqual(items[5].olderIds,['3'])
  assert.equal(items[2].latestId,undefined)
})

test('a pending insertion overlaps the start and interior but not the end of a replacement',()=>{
  const text='甲乙丙丁'
  const sources=new Map([['base',text]])
  const replacement={id:'replace',key:'base',offset:1,before:'乙丙',after:'新'}
  const missing={id:'gone',key:'expired',offset:1,before:'乙',after:'旧'}
  for (const offset of [1,2,3]) {
    const insert={id:'insert',key:'base',offset,before:'',after:'追加'}
    for (const pair of [[insert,replacement],[replacement,insert]]) {
      for (const pending of [pair,[...pair,missing]]) {
        const [older,newer]=reviewItems(pending,sources,text)
        const conflict=offset!==3
        assert.equal(older.conflict,conflict)
        assert.equal(newer.conflict,conflict)
        assert.equal(older.latestId,conflict ? newer.id : undefined)
        assert.deepEqual(newer.olderIds,conflict ? [older.id] : undefined)
      }
    }
  }
})
