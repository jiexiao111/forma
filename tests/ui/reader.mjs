import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {setTimeout as wait} from 'node:timers/promises'
import {JSDOM} from 'jsdom'

test('独立预览前进和后退恢复各页位置，新链接清除前进记录，延迟响应不覆盖当前页', async t => {
  const html = readFileSync(new URL('../../web/reader.html',import.meta.url),'utf8')
  const {window} = new JSDOM(html,{pretendToBeVisual:true,url:'http://127.0.0.1/d/test/reader.html?id=once'})
  for (const key of ['window','document','MutationObserver','Element','HTMLElement','Node','Window',
    'location','requestAnimationFrame','cancelAnimationFrame','Range','DOMRect','Text','getComputedStyle']) {
    globalThis[key] = window[key]
  }
  window.Range.prototype.getClientRects = () => []
  window.Range.prototype.getBoundingClientRect = () => new DOMRect()
  const q = selector => document.querySelector(selector)
  const dialog = q('#fileViewer')
  dialog.showModal = () => { dialog.open = true }
  t.after(() => {
    dialog.open = false
    dialog.dispatchEvent(new window.Event('close'))
    window.close()
  })

  const calls = []
  const index = '[说明](说明.md) [图](图.html) [笔记](笔记.txt)'
  let delay = false, release
  t.mock.method(globalThis,'fetch',async (route,options) => {
    const body = JSON.parse(options.body)
    calls.push([route,body])
    if (route === './readpreview') return Response.json({documentId:'doc',version:'v1',
      id:'a',kind:'markdown',name:'目录.md',text:index})
    if (body.at === index.indexOf('[图]')) return Response.json({kind:'html',name:'图.html',url:'/preview/once'})
    if (body.at === index.indexOf('[笔记]')) return Response.json({kind:'text',name:'笔记.txt',text:'内容'})
    if (body.source === 'b') return Response.json({error:'文件找不到'},{status:404})
    if (delay) await new Promise(resolve => { release = resolve })
    return Response.json({id:'b',kind:'markdown',name:'说明.md',text:'[下一级](缺失.txt)'})
  })
  await import('../../web/reader.js')
  await wait(0)
  const click = async selector => { q(selector).click(); await wait(0) }
  const first = q('.cm-scroller')
  assert.deepEqual(calls[0],['./readpreview',{ticket:'once'}])
  const back = q('#backFile'), forward = q('#forwardFile')
  assert(!q('#fileNavigation').hidden)
  assert(back.disabled && forward.disabled)
  first.scrollTop = 555
  await click('.md-link')
  assert.equal(document.title,'说明.md')
  assert.equal(back.querySelector('span').textContent,'目录.md')
  assert(!back.disabled && forward.disabled)
  const second = q('.cm-scroller')
  second.scrollTop = 266
  await click('.md-link')
  assert.equal(q('[role=status]').textContent,'文件找不到')
  await click('#backFile')
  assert.equal(q('.cm-scroller'),second)
  assert.equal(second.scrollTop,266)
  await click('#backFile')
  assert.equal(document.title,'目录.md')
  assert.equal(q('.cm-scroller'),first)
  assert.equal(first.scrollTop,555)
  assert(back.disabled && !forward.disabled)
  assert.equal(forward.querySelector('span').textContent,'说明.md')
  first.scrollTop = 600
  await click('#forwardFile')
  assert.equal(q('.cm-scroller'),second)
  assert.equal(second.scrollTop,266)
  second.scrollTop = 178
  await click('#forwardFile')
  assert.equal(q('[role=status]').textContent,'文件找不到')
  assert(forward.disabled)
  await click('#backFile')
  assert.equal(second.scrollTop,178)
  await click('#backFile')
  assert.equal(first.scrollTop,600)
  assert.equal(calls.length,3)
  const links = first.querySelectorAll('.md-link')
  links[1].click()
  await wait(0)
  const frame = q('iframe')
  assert(frame && forward.disabled)
  assert.equal(frame.getAttribute('sandbox'),'allow-scripts')
  assert.equal(frame.referrerPolicy,'no-referrer')
  assert.equal(frame.getAttribute('src'),'/preview/once')
  const loaded = calls.length
  await click('#backFile')
  assert(frame.isConnected && frame.hasAttribute('inert'))
  await click('#forwardFile')
  assert.equal(q('iframe'),frame)
  assert.equal(calls.length,loaded)
  assert(!frame.hasAttribute('inert'))
  await click('#backFile')
  links[2].click()
  await wait(0)
  assert(!frame.isConnected && forward.disabled)
  const note = q('.cm-scroller')
  note.scrollTop = 310
  await click('#backFile')
  await click('#forwardFile')
  assert.equal(document.title,'笔记.txt')
  assert.equal(q('.cm-scroller').scrollTop,310)
  await click('#backFile')
  delay = true
  await click('.md-link')
  assert.deepEqual(calls.at(-1),['./previewlink',{documentId:'doc',version:'v1',at:0,source:'a'}])
  await click('#backFile')
  release()
  await wait(0)
  assert.equal(q('.cm-scroller'),first)
  assert.equal(document.title,'目录.md')
  assert(back.disabled && forward.disabled)
})
