import test from 'node:test'
import assert from 'node:assert/strict'
import {diffParts} from '../web/reviewdiff.js'

function check(before,after) {
  const parts=diffParts(before,after)
  assert.equal(parts.filter(p=>p.type!=='insert').map(p=>p.text).join(''),before)
  assert.equal(parts.filter(p=>p.type!=='delete').map(p=>p.text).join(''),after)
  for (const [i,part] of parts.entries()) {
    assert(part.text && ['equal','delete','insert'].includes(part.type))
    assert.notEqual(parts[i-1]?.type,part.type)
  }
  return parts.map(p=>[p.type,p.text])
}

test('分开标出中文段落中的多处小改动，保留 Markdown 链接和行尾',()=>{
  const middle='标题\r\n\r\n[指南](../使用指南/README.md#章节)\n下周'
  assert.deepEqual(check('一、旧'+middle+'二交稿。','一、新'+middle+'三交稿。'),[
    ['equal','一、'],['delete','旧'],['insert','新'],['equal',middle],
    ['delete','二'],['insert','三'],['equal','交稿。'],
  ])
  assert.deepEqual(check('先保存。再保存。先保存。','先保存。再提交。先保存。'),[
    ['equal','先保存。再'],['delete','保存'],['insert','提交'],['equal','。先保存。'],
  ])
})

test('插入、删除、相同内容和重写段落不产生空标记或零散标点',()=>{
  assert.deepEqual(check('',''),[])
  assert.deepEqual(check('','标题'),[['insert','标题']])
  assert.deepEqual(check('标题',''),[['delete','标题']])
  assert.deepEqual(check('  ','  '),[['equal','  ']])
  assert.deepEqual(check('甲乙','甲 乙'),[['equal','甲'],['insert',' '],['equal','乙']])
  const a='红枣，石榴，西瓜。',b='优美，晴空，蔚蓝！'
  assert.deepEqual(check(a,b),[['delete',a],['insert',b]])
})

test('表情序列、组合重音和换行符作为完整字符比较',()=>{
  for (const [a,b] of [['👩🏽‍💻','👩🏾‍💻'],['e\u0301','e\u0300'],['🇨🇳','🇨🇦'],['\r\n','\n']]) {
    assert.deepEqual(check('甲'+a+'乙','甲'+b+'乙'),[
      ['equal','甲'],['delete',a],['insert',b],['equal','乙'],
    ])
  }
})

test('长文只细分修改片段，海量重复和整段改写的输出规模受限',()=>{
  const huge='正文'.repeat(500000)
  assert.deepEqual(check(huge+'👩‍🚀'+huge,huge+'👩‍🔬'+huge),[
    ['equal',huge],['delete','👩‍🚀'],['insert','👩‍🔬'],['equal',huge],
  ])
  const fixed='每段内容保留。\n'.repeat(2000)
  assert.deepEqual(check('第一稿\n'+fixed+'下午好','第二稿\n'+fixed+'上午好').filter(([t])=>t!=='equal'),
    [['delete','一'],['insert','二'],['delete','下'],['insert','上']])
  assert(check('甲乙丙'.repeat(2500),'甲乙丁'.repeat(2500)).length<1000)
  assert(check('甲\n'.repeat(100000),'乙\n'.repeat(100000)).length<10)
})
