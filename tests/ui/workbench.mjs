// This optional suite executes the actual offline frontend, including CodeMirror.
// Geometry and input methods still need to be checked in a browser.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { JSDOM } from 'jsdom'

const initial = '# 一级标题\n\n**加粗** [链接](https://example.com/)\n\n## 次级标题\n\n写作内容'

function mockService(t) {
  const doc = { id: 'A', folder: '旅行手记', folderBound:true, materialScope:'travel', name: '草稿.md', version: 'v1', text: initial, session: {
    status: 'connected', history: [], url: 'codex://threads/defbad',
  }, suggestions: [] }
  let rev = 1
  let browseFolder = false
  let failState = false
  let sibling = '旅行随笔.markdown'
  let picker
  const blocked = []
  const requests = []
  const bump = () => { doc.version = 'v' + (++rev) }
  function activate(item,keepCurrent) {
    const {currentId,currentTitle,history}=doc.session
    const remaining=history.filter(s=>s.id!==item.id)
    if (keepCurrent && currentId) remaining.unshift({id:currentId,title:currentTitle,kind:doc.session.kind})
    const openUrl='codex://threads/'+item.id+'?browserUrl=fixture'
    doc.session={status:'connected',currentId:item.id,currentTitle:item.title,history:remaining,url:openUrl,
      canReadLabels:doc.session.canReadLabels,kind:item.kind}
    return Response.json({...doc,openUrl})
  }
  function edit(before, after, current = before) {
    const start = doc.text.indexOf(current)
    return { id: before, before, after, current, start, end: start + current.length,
      conflict: start < 0 || before !== current }
  }
  t.mock.method(globalThis, 'fetch', async (route, options) => {
    if (route.startsWith('./state')) {
      if (failState) {
        failState=false
        throw new TypeError('Forma is restarting')
      }
      const response=doc.expired ? Response.json({error:'会话已解绑。'},{status:410}) : Response.json(doc)
      if (doc.waitForState) await doc.waitForState
      return response
    }
    if (route === './materials?scope=' + doc.materialScope) {
      return Response.json({items:doc.materialScope==='travel' ? [{id:'note', name:'旅行 记录.txt', size:15,
        relativePath:'assets/旅行 记录.txt', used:true, referenceCount:2, kind:'text'}] : []})
    }
    if (route === './material?scope=travel&id=note') return new Response('旅行记录的内容')
    const body = JSON.parse(options.body)
    requests.push({ route, ...body })
    if (route.startsWith('./comment')) return Response.json(await doc.comment(route,body))
    if (route === './taskreview' && doc.review) return Response.json(doc.review)
    if (route === './taskfeedback' && doc.feedback) return doc.feedback(body)
    if (route === './taskopen' && doc.openReview) return doc.openReview(body)
    if (route === './previewlink' && doc.preview) return doc.preview(body)
    if (route === './sessiondetect') return Response.json(await doc.detect(options.signal))
    if (route === './sessionlabels') return Response.json({labels:await doc.labels})
    if (route === './bindoptions') return Response.json(await doc.lookup(body))
    if (route === './bindsession') {
      doc.session={status:'connected',currentId:doc.pickId,history:[]}
      return Response.json(doc)
    }
    if (route === './previewlink' && body.window) return Response.json({opened:true})
    if (route === './previewlink') return Response.json({
      kind:'markdown', name:'说明.md', id:'preview', text:'# 文件内容',
    })
    if (route === './choose' || route === './openincodex' || route === './imagewindow') return Response.json({ok:true})
    if (route === './session' && body.action==='new' && doc.destination) return Response.json({...doc,...doc.destination})
    if (route === './session' && body.action==='restore') {
      const item=doc.session.history.find(s=>s.id===body.threadId)
      if (!item || item.unavailable || body.currentId!==doc.session.currentId) {
        return Response.json({error:'所选会话暂时无法连接。'},{status:409})
      }
      if (doc.destination) return Response.json({...doc,...doc.destination})
      return activate(item,true)
    }
    if (route === './sessionarchive') {
      if (doc.archiveError) return Response.json({error:doc.archiveError},{status:409})
      doc.labels.find(item=>item.id===body.threadId).archived=body.archived
      if (body.threadId===doc.session.currentId) {
        doc.session={...doc.session,status:body.archived ? 'archived' : 'offline',url:undefined}
        return Response.json({archived:body.archived,session:doc.session})
      }
      return Response.json({archived:body.archived})
    }
    if (route === './unbind') {
      const {currentId,history} = doc.session
      const next=history.find(item=>item.id===doc.fallbackId)
      if (currentId===body.threadId && next) return activate(next,false)
      doc.session = body.threadId === currentId
        ? {status:'offline',currentId:null,detached:true,history}
        : {...doc.session,history:history.filter(item=>item.id!==body.threadId)}
      return Response.json(doc)
    }
    if (route === './folders') return Response.json({folders:[
      {key:'current',parent:'01_forma/草稿箱',name:doc.folder,current:true}, {key:'other',name:'产品发布',current:false},
    ]})
    if (route === './tasks' || route==='./removetask' || (route==='./removerecent' && body.fromTasks)) return Response.json({folders:[
      {key:'task:current',name:doc.folder,current:true,recentKey:'current'},
      {key:'task:产品发布',name:'产品发布',recentKey:route==='./removerecent' ? undefined : 'other'},
      ...['设计调研','读书笔记','日本旅行','项目复盘'].map(name=>({key:'task:'+name,name})),
      {key:'task:old',name:'API 方案',parent:'旧项目'},
    ].filter(f=>route!=='./removetask' || f.key!==body.folderKey)})
    if (route === './removerecent') return Response.json({folders:[{key:'current',name:doc.folder,current:true}]})
    if (['./trashdocument','./trashfolder','./movedocument','./movefolder'].includes(route)) return Response.json({ok:true})
    if (route === './switchfolder') {
      if (!browseFolder) return Response.json({ok:true})
      Object.assign(doc,{folder:'产品发布',listingId:'new-list',session:{...doc.session,browsing:true,sessionFolder:'产品发布'}})
      return Response.json({ok:true,state:doc})
    }
    if (picker && ['./documents','./select','./create','./renamedocument'].includes(route)) return picker(route,body)
    if (route === './documents') return Response.json({bound:true, documents:[
      {name:doc.name, current:true, pending:doc.suggestions.length}, {name:doc.id==='B' ? sibling : '正文.md', current:false},
    ]})
    if (route === './select') {
      // The two files deliberately have identical text and disk version.
      Object.assign(doc,{id:'B',name:body.name,suggestions:[]})
      return Response.json(doc)
    }
    if (blocked.length) await blocked.shift()
    if (body.version !== doc.version) {
      return Response.json({ state: doc, error: '内容冲突' }, { status: 409 })
    }
    if (route==='./renamefolder' || route==='./renamedocument') {
      const folder=route==='./renamefolder'
      assert.equal(body.documentId,doc.id)
      // Another folder awaits native confirmation. Neither action switches the open document.
      if (folder && body.folderKey) return Response.json(doc)
      if (!folder && body.targetName) {
        assert.equal(body.targetName,sibling)
        assert.equal(body.previous,sibling)
        sibling=body.name+'.markdown'
        return Response.json(doc)
      }
      assert.equal(body.previous,folder ? doc.folder : doc.name)
      if (body.name==='已有') return Response.json({error:'名称已被使用，请换个名字。'},{status:409})
      if (folder) { doc.folder=body.name; doc.materialScope='renamed-folder' }
      else doc.name=/\.(md|markdown)$/i.test(body.name) ? body.name : body.name+'.md'
      return Response.json(doc)
    }
    if (route === './save') {
      doc.text = body.text
    } else if (route === './decide') {
      for (const id of body.ids) {
        const change = doc.suggestions.find(s => s.id === id)
        if (body.decision === 'accept') doc.text = doc.text.replace(change.current, change.after)
      }
      doc.suggestions = doc.suggestions.filter(s => !body.ids.includes(s.id))
    } else throw new Error('Unexpected request ' + route)
    bump()
    return Response.json(doc)
  })
  return { doc, requests, edit,
    failNextState() { failState=true },
    setPicker(handle) { picker=handle },
    browseFolder() { browseFolder=true },
    external() { doc.text += '外部更新'; bump() },
    holdSave() {
      let release
      blocked.push(new Promise(resolve => { release = resolve }))
      return release
    },
  }
}

function workbenchWindow(search = '') {
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8')
  const {window} = new JSDOM(html, {pretendToBeVisual:true, url:'http://127.0.0.1/d/fixture/' + search})
  // Each test file runs in a separate Node process.
  for (const key of ['window','document','MutationObserver','Element','HTMLElement','Node','Window',
    'location','requestAnimationFrame','cancelAnimationFrame','Range','KeyboardEvent','Event',
    'DOMRect','Text','MouseEvent','Selection','getComputedStyle']) {
    globalThis[key] = window[key]
  }
  Object.defineProperty(globalThis, 'navigator', {value: window.navigator, configurable: true})
  window.Range.prototype.getClientRects = () => []
  window.Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
  globalThis.confirm = () => true
  return window
}

test('隐藏、换库或再次刷新时中止旧的素材列表请求，迟到结果不改变当前列表',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {createMaterials}=await import('../../web/materials.js')
  const panel=document.querySelector('#materials')
  const pending=[]
  const materials=createMaterials(panel,async(route,body,signal)=>{
    const result=Promise.withResolvers()
    pending.push({signal,...result})
    return result.promise
  })
  const state={materialScope:'task',folderBound:true}
  const hidden=materials.show(state)
  materials.hide()
  const original=materials.show(state)
  const refreshed=materials.show({...state,materialRevision:'changed'})
  const current=materials.show({...state,materialScope:'other'})
  pending[3].resolve({items:[{name:'新素材',relativePath:'较长的旧稿名称.assets/新素材',size:1}]})
  await current
  pending[0].reject(Error('旧请求失败'))
  pending[1].resolve({items:[]})
  pending[2].reject(Error('刷新已过期'))
  await Promise.all([hidden,original,refreshed])
  assert.deepEqual(pending.map(item=>item.signal?.aborted),[true,true,true,false])
  assert.equal(panel.querySelector('.mat-name.scroll-name').textContent,'新素材')
  assert.equal(panel.querySelector('.mat-size .scroll-name').textContent,'较长的旧稿名称.assets')
  assert.equal(panel.querySelector('.mat-size').textContent,'较长的旧稿名称.assets · 1 B')
  assert.equal(panel.querySelector('.mat-error').textContent,'')
  assert(!panel.querySelector('.mat-refresh').disabled)
})

test('读取素材期间打开旧预览，更新提示不会被过期列表清掉',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {createMaterials}=await import('../../web/materials.js')
  const panel=document.querySelector('#materials')
  const result=Promise.withResolvers()
  let calls=0
  const materials=createMaterials(panel,async()=>++calls===2 ? result.promise :
    {items:[{id:String(calls),name:'资料'+calls+'.txt',kind:'text',size:6}]})
  t.mock.method(globalThis,'fetch',async()=>new Response('原素材'))
  const state={materialScope:'task',folderBound:true}
  await materials.show(state)
  const old=materials.show({...state,materialRevision:'a'})
  panel.querySelector('.mat-row').click()
  await wait(0)
  await materials.show({...state,materialRevision:'b'})
  result.resolve({items:[]})
  await old
  assert.match(panel.querySelector('.mat-status').textContent,/刷新素材/)
  assert.match(panel.querySelector('.mat-preview').textContent,/原素材/)
  assert(!panel.querySelector('.mat-refresh').disabled)
  await panel.querySelector('.mat-refresh').onclick()
  assert.equal(panel.querySelector('.mat-name').textContent,'资料3.txt')
})

test('只读会话收稿后只刷新一次素材，不关闭已展开的预览', async t => {
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {createMaterials}=await import('../../web/materials.js')
  const panel=document.querySelector('#materials')
  let calls=0
  const materials=createMaterials(panel,async()=>({items:[
    {id:String(++calls),name:'资料'+calls+'.txt',kind:'text',size:6}
  ]}))
  t.mock.method(globalThis,'fetch',async()=>new Response('原素材'))
  const state={materialScope:'task',folderBound:true}
  await materials.show(state)
  state.materialRevision='a'
  await materials.show(state)
  await materials.show(state)
  assert.equal(calls,2)
  assert.equal(panel.querySelector('.mat-name').textContent,'资料2.txt')
  panel.querySelector('.mat-row').click()
  await wait(0)
  await materials.show({...state,materialRevision:'b'})
  assert.equal(calls,2)
  assert.match(panel.querySelector('.mat-preview').textContent,/原素材/)
  assert.match(panel.querySelector('.mat-status').textContent,/刷新素材/)
})

test('素材行可直接复制引用，不加载预览或关闭正在看的素材', async t => {
  const window = workbenchWindow()
  t.after(()=>window.close())
  const {createMaterials} = await import('../../web/materials.js')
  const panel = document.querySelector('#materials')
  const materials = createMaterials(panel, async () => ({items:[
    {id:'note',name:'说明.md',relativePath:'assets/说明.md',kind:'text',size:10},
    {id:'cover',name:'图 [1](#).png',relativePath:'旧稿.assets/图 [1](#).png',kind:'image',size:20},
    {id:'unknown',name:'无路径',kind:'file',size:1},
  ]}))
  const fetch = t.mock.method(globalThis,'fetch',async()=>new Response('说明正文'))
  const writeText = t.mock.fn(async()=>{})
  Object.defineProperty(navigator,'clipboard',{value:{writeText}})
  const task = {materialScope:'task',folderBound:true}
  await materials.show(task)
  const [note,cover,unknown] = panel.querySelectorAll('.mat-list li')
  const copy = note.querySelector('.mat-copy')
  assert.equal(unknown.querySelector('.mat-copy'),null)
  assert.match(copy.getAttribute('aria-label'),/复制引用.*说明\.md/)
  copy.click()
  await wait(0)
  assert.equal(writeText.mock.calls[0].arguments[0],'[说明.md](assets/说明.md)')
  assert.equal(fetch.mock.callCount(),0)
  assert.equal(panel.querySelector('.mat-preview'),null)
  assert.equal(note.querySelector('.mat-row').getAttribute('aria-expanded'),'false')
  assert(copy.classList.contains('copied'))
  note.querySelector('.mat-row').click()
  await wait(0)
  const preview = note.querySelector('.mat-preview')
  assert.match(preview.textContent,/说明正文/)
  const imageCopy = cover.querySelector('.mat-copy')
  await materials.show({...task,directory:'项目/方案'})
  imageCopy.click()
  await wait(0)
  assert.equal(writeText.mock.calls[1].arguments[0],
    '![图 \\[1\\](#).png](../../旧稿.assets/图%20%5B1%5D%28%23%29.png)')
  assert.equal(panel.querySelector('.mat-preview'),preview)
  assert.equal(cover.querySelector('.mat-row').getAttribute('aria-expanded'),'false')
  assert.equal(fetch.mock.callCount(),1)

  writeText.mock.mockImplementation(async()=>{ throw Error('拒绝访问剪贴板') })
  imageCopy.click()
  await wait(0)
  const manual = cover.querySelector('.mat-manual input')
  assert(manual.readOnly)
  assert.equal(manual.value,writeText.mock.calls[1].arguments[0])
  assert.equal(manual.selectionStart,0)
  assert.equal(manual.selectionEnd,manual.value.length)
  manual.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  assert.equal(document.activeElement,imageCopy)
  assert.equal(panel.querySelector('.mat-manual'),null)
  assert.equal(panel.querySelector('.mat-preview'),preview)
  let reject
  writeText.mock.mockImplementation(()=>new Promise((_,fail)=>{ reject=fail }))
  imageCopy.click()
  await materials.show(task)
  reject(Error('旧路径已失效'))
  await wait(0)
  assert.equal(panel.querySelector('.mat-manual'),null)
  materials.hide()
})

test('工作台离线交互', async t => {
  const window = workbenchWindow()
  const service = mockService(t)
  const {doc, requests, edit} = service
  const q = selector => document.querySelector(selector)
  const pageBuild='1'.repeat(32)
  q('meta[name="forma-build"]').content=pageBuild
  doc.buildId=pageBuild
  const click = async selector => {
    assert.equal(q(selector).disabled, false, selector)
    q(selector).click()
    await wait(0)
  }
  // Drive polling explicitly; don't let timers mask request ordering bugs.
  const interval = globalThis.setInterval
  let pollTimer
  t.mock.method(globalThis, 'setInterval', (fn, delay) => {
    if (delay!==1500) return interval(fn, delay)
    pollTimer=fn
    return 0
  })
  // Run the actual timer callback. A visibility or focus event can bypass
  // the detection cooldown and would hide a stalled foreground page.
  function foregroundTicks(t) {
    let now=Date.now()
    t.mock.method(Date,'now',()=>now)
    return async (count=1)=>{
      for (let i=0;i<count;i++) {
        now+=1500
        pollTimer()
        await wait(0)
      }
    }
  }
  const poll = async () => { document.dispatchEvent(new Event('visibilitychange')); await wait(0) }
  const focusWindow = async () => { window.dispatchEvent(new Event('focus')); await wait(0) }
  const shortcut = () => document.dispatchEvent(new KeyboardEvent('keydown', {metaKey:true, key:'s'}))
  const {EditorView} = await import('../../web/vendor.js')
  await import('../../web/app.js')
  await wait(15)
  const view = EditorView.findFromDOM(q('.cm-content'))
  t.after(() => { view?.destroy(); window.close() })
  const text = () => view.state.doc.toString()
  const append = insert => view.dispatch({changes: {from: view.state.doc.length, insert}})

  assert.equal(q('#editor').dataset.mode,'edit')
  assert.equal(q('#modes [aria-pressed=true]').dataset.mode,'edit')
  assert(!view.state.readOnly)

  await t.test('选文只暂存，打开侧聊失败保留备注，多个侧聊选定后再发送', async () => {
    const savedSession=doc.session, url=location.href
    const currentId='c962cf39-860f-47c8-859a-8f95619fadaa'
    doc.session={...savedSession,currentId,pageId:currentId,busy:true,kind:'ordinary'}
    const pending=Promise.withResolvers()
    let sides=[], lookup
    doc.comments={revision:0,items:[]}
    doc.comment=async(route,data)=>{
      assert.equal(data.documentId,'A')
      assert.equal(data.revision,doc.comments.revision)
      if (route==='./commenttargets') { await lookup?.promise; return {sides} }
      if (route==='./commentsend' && data.createSide) return {...doc.comments,error:'侧聊未就绪，评论已保留。'}
      if (route==='./commentsend') await pending.promise
      return doc.comments={revision:data.revision+1,items:data.items ?? []}
    }
    await poll()
    const from=initial.indexOf('**'),to=initial.indexOf('##')
    const select=()=>view.dispatch({selection:{anchor:from,head:to}})
    select()
    const at=requests.length
    await click('[data-comment]')
    assert.equal(requests.at(-1).route,'./commentsave')
    assert.equal(doc.comments.items[0].text,initial.slice(from,to))
    const edit=(selector,value)=>{
      const note=q(selector)
      note.value=value
      note.dispatchEvent(new window.Event('input'))
    }
    edit('#draftNote','压缩成一句话')
    await click('#draftDone')
    await click('#commentsToggle')
    assert.equal(q('#commentList textarea').value,'压缩成一句话')
    await new Promise(resolve=>requestAnimationFrame(resolve))
    const stayedInList=document.activeElement===q('#commentsClose')
    edit('#commentList textarea','保留细节')
    await click('.comment-quote')
    assert.equal(q('#draftNote').value,'保留细节')
    await click('#draftDone')
    await poll()
    assert.equal(doc.comments.items[0].note,'保留细节')
    select()
    await click('[data-comment]')
    assert.equal(q('#commentCount').textContent,'2')
    await click('#draftDelete')
    assert.equal(q('#commentCount').textContent,'1')
    assert(requests.slice(at).every(r=>r.route==='./commentsave'))
    await click('#commentsToggle')
    assert.match(q('#commentMessage').textContent,/侧聊只讨论.*主聊送审/)
    q('#commentSide').focus()
    await click('#commentSide')
    assert.equal(q('#commentMessage').textContent,'侧聊未就绪，评论已保留。')
    assert(document.activeElement===q('#commentSide'))
    assert.equal(q('#commentList textarea').value,'保留细节')
    assert.equal(requests.at(-1).target,'side')
    assert.equal(requests.at(-1).createSide,true)
    const afterFailure=requests.length
    sides=[{id:'x',title:'第一条'},{id:'y',title:'第二条'}]
    await click('#commentSide')
    const firstFocused=document.activeElement===q('#commentSides button')
    assert.equal(q('#commentSides').childElementCount,2)
    assert.match(q('#commentMessage').textContent,/选择接收/)
    q('#commentSides button').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
    assert(document.activeElement===q('#commentsToggle'))
    await click('#commentsToggle')
    lookup=Promise.withResolvers()
    q('#commentSide').focus()
    await click('#commentSide')
    assert(document.activeElement===q('#commentMessage'))
    assert(q('#commentMain').disabled && q('#commentSide').disabled)
    await click('#commentsClose')
    await click('#commentsToggle')
    lookup.resolve()
    await wait(5)
    const staleChoice=!q('#commentSides').hidden
    assert(document.activeElement===q('#commentsClose'))
    await click('#commentsClose')
    await click('#commentsToggle')
    assert(q('#commentSides').hidden)
    assert.match(q('#commentMessage').textContent,/侧聊只讨论/)
    assert.equal(q('#commentList textarea').value,'保留细节')
    assert(!requests.slice(afterFailure).some(r=>r.route==='./commentsend'))
    sides=[{id:'x',title:'第一条'},{id:'z',title:'新讨论'}]
    await click('#commentSide')
    assert.equal(q('#commentSides button:last-child').textContent,'新讨论')
    await click('#commentSides button:last-child')
    assert.equal(requests.at(-1).sideId,'z')
    assert(!('createSide' in requests.at(-1)))
    assert.equal(requests.slice(afterFailure).filter(r=>r.route==='./commentsend').length,1)
    assert.equal(q('#commentMessage').textContent,'正在打开侧聊，就绪后自动发送…')
    assert.equal(requests.at(-1).currentId,currentId)
    assert(q('#commentMain').disabled)
    await poll()
    assert(q('[data-comment]').disabled)
    assert.equal(q('#commentCount').textContent,'1')
    await click('#commentsClose')
    view.focus()
    pending.resolve()
    await wait(10)
    const keptEditor=view.hasFocus
    assert.equal(q('#commentCount').textContent,'0')
    assert.equal(q('#draftPins').childElementCount,0)
    assert(!q('#draftTools').hidden && !q('[data-comment]').disabled)
    assert.equal(location.href,url)
    assert.equal(text(),initial)
    view.dispatch({selection:{anchor:0}})
    requests.splice(at)
    delete doc.comment
    delete doc.comments
    doc.session=savedSession
    await poll()
    assert.deepEqual({firstFocused,staleChoice,keptEditor,stayedInList},
      {firstFocused:true,staleChoice:false,keptEditor:true,stayedInList:true})
  })

  for (const [target,button] of [['main','#commentMain'],['side','#commentSide']]) {
    await t.test('发送前暂存失败，重新保存只存草稿，再点发送才投递到'+(target==='main'?'主聊':'侧聊'),async t=>{
      const prior=doc.session, at=requests.length
      const item={id:'a',from:2,to:6,source:'一级标题',text:'一级标题',note:'原建议'}
      doc.session={...prior,currentId:'main',pageId:'main',kind:'ordinary'}
      doc.comments={revision:target==='main'?20:30,items:[item]}
      const sent=[], receipt=Promise.withResolvers()
      let fail=true
      doc.comment=async(route,data)=>{
        if (route==='./commentsave') {
          if (fail) throw Error('暂存失败')
          return doc.comments={revision:data.revision+1,items:data.items}
        }
        if (route==='./commenttargets') return {sides:[{id:'side',title:'讨论'}]}
        sent.push([data.target,doc.comments.items[0].note])
        await receipt.promise
        return doc.comments={revision:data.revision+1,items:[]}
      }
      t.after(async()=>{
        receipt.resolve()
        if (!q('#commentsPanel').hidden) await click('#commentsClose')
        requests.splice(at)
        delete doc.comment
        delete doc.comments
        delete doc.notice
        doc.session=prior
        await poll()
      })
      await poll()
      await click('#commentsToggle')
      const field=q('#commentList textarea')
      field.value='新建议'
      field.dispatchEvent(new Event('input'))
      q(button).focus()
      await click(button)
      assert(document.activeElement===q('#commentRetry'))
      assert.match(q('#notice span').textContent,/评论未保存/)
      const warning=!!q('#notice.warning') && !!q('#commentMessage.warning')
      const failedLabel=q('#commentsToggle').getAttribute('aria-label')
      assert(!q('#commentRetry').hidden && q(button).disabled)
      await click('#commentRetry')
      assert.equal(q('#commentsStatus').textContent,'未保存')
      assert.doesNotMatch(q('#commentMessage').textContent,/已暂存|正在发送/)
      if (target==='side') {
        doc.notice='其他操作的提示'
        await poll()
      }
      fail=false
      q('#commentRetry').focus()
      await click('#commentRetry')
      assert.equal(document.activeElement,q('#commentsClose'))
      await poll()
      await click('#commentsClose')
      await click('#commentsToggle')
      assert.equal(q('#commentsStatus').textContent,'已暂存')
      const recovered=!q('#commentMessage.warning') && !q('#commentsToggle.warning')
      assert.equal(q('#commentMessage').textContent,'评论已暂存，尚未发送。请再次点击「'+q(button).textContent+'」。')
      assert(q('#commentRetry').hidden && !q(button).disabled)
      if (target==='side') assert.equal(q('#notice span').textContent,doc.notice)
      else assert(q('#notice').hidden)
      assert.equal(doc.comments.items[0].note,'新建议')
      assert.equal(field.value,'新建议')
      assert.deepEqual(sent,[])
      assert(!requests.slice(at).some(r=>r.route==='./commenttargets'))
      await click(button)
      assert.equal(q('#commentMessage').textContent,target==='side' ? '正在打开侧聊，就绪后自动发送…' : '正在发送…')
      assert(q(button).disabled)
      assert.deepEqual(sent,[[target,'新建议']])
      receipt.resolve()
      await poll()
      assert.equal(q('#commentCount').textContent,'0')
      assert.equal(text(),initial)
      assert(warning && recovered)
      assert.match(failedLabel,/评论.*1.*未保存/)
    })
  }

  await t.test('主聊投递失联后只核对。取消恢复、解绑后恢复、迟到的回执均不重发',async t=>{
    const prior=doc.session, at=requests.length, currentId='main'
    const item={id:'a',from:2,to:6,source:'一级标题',text:'一级标题',note:'换个标题'}
    doc.directory='计划/本月'
    doc.session={...prior,currentId,pageId:currentId,kind:'ordinary'}
    doc.comments={revision:50,items:[item]}
    let delivered=false
    doc.comment=(route,data)=>{
      assert.equal(data.revision,doc.comments.revision)
      if (route==='./commentsend') {
        assert.equal(data.currentId,currentId)
        assert.equal(data.target,'main')
        return doc.comments={revision:data.revision+1,items:[item],pending:'主聊'}
      }
      if (route==='./commentstatus') return doc.comments
      assert.equal(route,'./commentrestore')
      assert.equal(data.confirm,true)
      return doc.comments={revision:data.revision+1,items:delivered?[]:[item]}
    }
    await poll()
    await click('#commentsToggle')
    assert.equal(q('#commentSource').textContent,'计划/本月/草稿.md')
    await click('#commentMain')
    assert(q('#commentMain').hidden && q('#commentList textarea').readOnly)
    await click('#commentCheck')
    assert.equal(requests.at(-1).route,'./commentstatus')
    assert.match(q('#commentMessage').textContent,/不会自动重发/)
    const answer=t.mock.method(globalThis,'confirm',()=>false)
    await click('#commentRestore')
    assert.match(answer.mock.calls[0].arguments[0],/不会撤回.*重复/)
    assert.equal(requests.at(-1).route,'./commentstatus')
    doc.session=prior
    await poll()
    assert(q('#commentCheck').disabled)
    answer.mock.mockImplementation(()=>true)
    await click('#commentRestore')
    assert.equal(requests.at(-1).route,'./commentrestore')
    assert.equal(q('#commentList textarea').value,item.note)
    assert(!q('#commentList textarea').readOnly)
    assert(q('#commentMain').disabled)
    doc.session={...prior,currentId,pageId:currentId,kind:'ordinary'}
    await poll()
    await click('#commentMain')
    delivered=true
    await click('#commentRestore')
    assert.match(q('#commentMessage').textContent,/已确认/)
    assert.equal(q('#commentCount').textContent,'0')
    assert.equal(requests.slice(at).filter(r=>r.route==='./commentsend').length,2)
    assert.equal(text(),initial)
    await click('#commentsClose')
    requests.splice(at)
    delete doc.directory
    delete doc.comments
    delete doc.comment
    doc.session=prior
    await poll()
  })

  await t.test('保存冲突可核对两版，保留并发新增，不复活已送出评论，载入新版先确认',async t=>{
    const prior=doc.session, at=requests.length
    const item={id:'a',from:2,to:6,source:'一级标题',text:'一级标题',note:'原建议'}
    const edit=value=>{
      const field=q('#commentList textarea')
      field.value=value
      field.dispatchEvent(new Event('input'))
    }
    doc.session={...prior,currentId:'main',pageId:'main',kind:'ordinary'}
    doc.comments={revision:80,items:[item,{...item,id:'sent'}]}
    const fetch=globalThis.fetch
    const saves=[]
    t.mock.method(globalThis,'fetch',async(route,options)=>{
      if (route!=='./commentsave') return fetch(route,options)
      const {revision,items}=JSON.parse(options.body)
      saves.push(revision)
      if (revision!==doc.comments.revision) return Response.json({error:'评论已变化'},{status:409})
      return Response.json(doc.comments={revision:revision+1,items})
    })
    doc.comment=route=>{
      assert.equal(route,'./commentread')
      return doc.comments
    }
    await poll()
    await click('#commentsToggle')
    edit('本页建议')
    doc.comments={revision:81,items:[{...item,note:'另一窗口'},{...item,id:'new',note:'另一页新增'}]}
    await click('#commentMain')
    assert.equal(requests.at(-1).route,'./commentread')
    assert.match(q('#commentOther').textContent,/另一窗口/)
    assert.equal(q('#commentList textarea').value,'本页建议')
    assert(q('#commentMain').hidden && q('#commentRetry').hidden)
    const name=doc.name, draft=doc.id
    let merged
    service.setPicker((route,{name:chosen})=>{
      if (route==='./documents') return Response.json({bound:true,documents:[
        {name:doc.name,current:true},{name:doc.id===draft?'另一篇.md':name,current:false}]})
      assert.equal(route,'./select')
      const back=chosen===name
      if (!back) merged=doc.comments
      return Response.json(Object.assign(doc,{id:back?draft:'other',name:chosen,
        comments:back?merged:{revision:0,items:[]}}))
    })
    t.after(()=>service.setPicker())
    const choose=async name=>{
      if (q('#fileList').closest('[hidden]') || !q('#fileList button[title="'+name+'"]')) await click('#filesButton')
      await click('#fileList button[title="'+name+'"]')
    }
    await choose('另一篇.md')
    assert.equal(doc.id,draft)
    assert(!requests.slice(at).some(r=>r.route==='./select'))
    if (q('#commentsPanel').hidden) await click('#commentsToggle')
    edit('手动合并了两版')
    await click('#commentMerge')
    assert.deepEqual(saves,[80,81])
    assert.deepEqual(doc.comments.items.map(x=>[x.id,x.note]),[['a','手动合并了两版'],['new','另一页新增']])
    assert(q('#commentConflict').hidden && !q('#commentMain').hidden)
    await choose('另一篇.md')
    assert.equal(doc.id,'other')
    assert.equal(q('#commentCount').textContent,'0')
    await choose(name)
    assert.equal(doc.id,draft)
    await click('#commentsToggle')
    assert.equal(q('#commentList textarea').value,'手动合并了两版')
    assert.equal(q('#commentCount').textContent,'2')
    assert.equal(text(),initial)
    edit('尚未确认')
    doc.comments={revision:83,items:[item],pending:'主聊'}
    await poll()
    assert(!q('#commentConflict').hidden && q('#commentMerge').hidden)
    const answer=t.mock.method(globalThis,'confirm',()=>false)
    await click('#commentLatest')
    assert.equal(q('#commentList textarea').value,'尚未确认')
    answer.mock.mockImplementation(()=>true)
    await click('#commentLatest')
    assert.equal(q('#commentList textarea').value,'原建议')
    assert(q('#commentList textarea').readOnly && !q('#commentRestore').hidden)
    doc.comments={revision:84,items:[]}
    await poll()
    assert.equal(q('#commentCount').textContent,'0')
    assert.deepEqual(saves,[80,81])
    assert(!requests.slice(at).some(r=>r.route==='./commentsend'))
    await click('#commentsClose')
    requests.splice(at)
    delete doc.comments
    delete doc.comment
    doc.session=prior
    await poll()
  })

  for (const concurrent of [false,true]) await t.test(
    '删掉重复选文的第二处不把评论移到第一处，'+(concurrent?'合并另一窗口的备注后':'')+'换篇重开仍保留原摘录',async t=>{
    const original={...doc}, at=requests.length
    t.after(async()=>{
      delete doc.comments
      delete doc.comment
      Object.assign(doc,original)
      await poll()
      requests.splice(at)
    })
    const item={id:'wed',from:3,to:5,text:'周三',source:'周三',note:'确认日期'}
    Object.assign(doc,{id:'wed',text:'周三和周三',version:'wed',comments:{revision:1,items:[item]}})
    doc.comment=async(route,{revision,items})=>{
      assert.equal(route,'./commentsave')
      assert.equal(revision,doc.comments.revision)
      return doc.comments={revision:revision+1,items}
    }
    await poll()
    view.dispatch({changes:{from:2,to:5}})
    if (concurrent) {
      doc.comments={revision:2,items:[{...item,note:'另一窗已改'}]}
      await poll()
      await click('#commentsToggle')
      assert(!q('#commentConflict').hidden)
      await click('#commentMerge')
      assert(q('.comment-quote').disabled)
      await click('#commentsClose')
    }
    window.dispatchEvent(new Event('pagehide'))
    await wait(0)
    await poll()
    assert.equal(doc.comments.items[0].detached,true)
    const saved={...doc}
    Object.assign(doc,{id:'other',comments:{revision:0,items:[]}})
    await poll()
    Object.assign(doc,saved)
    await poll()
    await click('#commentsToggle')
    assert(q('.comment-quote').disabled)
    assert.equal(q('#commentList textarea').value,concurrent?'另一窗已改':'确认日期')
    assert.equal(text(),'周三')
    await click('#commentsClose')
  })

  await t.test('顶栏显示当前权限模式，保留断连和权限无法确认的提示', async () => {
    const original = doc.session
    doc.session = {...original, kind:'ordinary'}
    await poll()
    assert.equal(q('#connectionText').textContent, '沿用 Codex')
    await click('#connection')
    assert.equal(q('#newThread').textContent,'新建会话')
    assert.equal(q('#sessionPanel > h2'), null)
    assert.equal(q('#sessionPanel').getAttribute('aria-label'), '会话')
    assert.doesNotMatch(q('#sessionPanel').textContent, /普通会话|文档会话|只读会话/)
    assert.equal(q('#sessionPanel > :not([hidden])'),q('#newThread'))
    assert(!q('#connection').title)
    assert(q('#sessionDesc').hidden)
    assert(q('#openThread').hidden)
    doc.session.busy = true
    await poll()
    assert.equal(q('#connectionText').textContent, '沿用 Codex · 处理中')
    doc.session.status = 'offline'
    await poll()
    assert.equal(q('#connectionText').textContent, '独立编辑')
    assert(!q('#sessionDesc').hidden)
    assert(!q('#reconnect').hidden)
    doc.session = {...original, currentId:'12345678-1234-4321-8765-123456780a41',kind:'readonly',
      observing:true, message:'暂时无法确认 Codex 的写入权限。'}
    await poll()
    assert.equal(q('#currentThread .session-permission').textContent,'只读权限待核实')
    assert.doesNotMatch(q('#currentThread').getAttribute('aria-label'),/只读保护/)
    assert.equal(q('#connectionText').textContent,'只读待核实')
    assert.equal(q('#connection').title,doc.session.message)
    assert(!q('#sessionDesc').hidden)
    assert.equal(q('#sessionDesc').textContent,doc.session.message)
    doc.session.observing=false
    doc.session.message='Forma 已核对保存的只读设置，只读取回复。'
    await poll()
    assert.equal(q('#connectionText').textContent,'只读保护')
    assert.equal(q('#currentThread .session-permission').textContent,'只读保护')
    assert.equal(q('#sessionDesc').textContent,'正文先审阅。建文件夹、保存文本素材无需确认。')
    assert(!q('#sessionDesc').hidden)
    doc.session = original
    await poll()
    assert.equal(q('#connectionText').textContent,'权限待核实')
    assert.equal(q('#sessionPanel > :not([hidden])'),q('#newThread'))
    assert(q('#sessionDesc').hidden)
    assert(!q('#connection').title)
    doc.session = {...original, busy:true}
    await poll()
    assert.equal(q('#connectionText').textContent,'权限待核实 · 处理中')
    assert(q('#sessionDesc').hidden)
    doc.session = original
    await poll()
    await click('#connection')
    assert.equal(requests.length, 0)
  })

  await t.test('仅独立浏览器在已连接时显示「在 Codex 中打开」', async () => {
    const original = doc.session
    for (const kind of ['ordinary','readonly']) {
      doc.session = {...original, kind}
      window.history.replaceState(null,'',location.pathname)
      await poll()
      assert(q('#openThread').hidden)
      assert(!q('#newThread').hidden)
      window.history.replaceState(null,'','?surface=browser')
      await poll()
      assert(!q('#openThread').hidden)
      assert.equal(q('#openThread').href,original.url)
      assert.equal(requests.length,0)
      const link=q('#openThread')
      link.addEventListener('click',event=>event.preventDefault(),{once:true})
      link.click()
      await wait(0)
      assert.deepEqual(requests.splice(0),[{route:'./openincodex',documentId:doc.id}])
      doc.session.status = 'offline'
      await poll()
      assert(q('#openThread').hidden)
    }
    doc.session = original
    window.history.replaceState(null,'',location.pathname)
    await poll()
    assert.equal(requests.length,0)
  })

  await t.test('会话菜单置顶当前会话，跳转不改变绑定，切换后同步更新且不重复显示', async () => {
    const original = doc.session
    const id = '01234567-89ab-cdef-0123-456789abf1e4'
    const other = id.slice(0,-4)+'715b'
    const title = '当前会话 · 12月30日 10:25 · f1e4'
    doc.session = {...original,currentId:id,currentTitle:title,
      url:'codex://threads/'+id+'?browserUrl=fixture',
      history:[{id:other,title:'会话 · 12月29日 21:31 · 715b'}]}
    await poll()
    await click('#connection')
    const link = q('#currentThread')
    assert.equal(q('#sessionPanel > :not([hidden])'),link.parentElement)
    assert.equal(link.getAttribute('aria-current'),'true')
    assert.equal(link.textContent,title)
    assert.equal(link.href,'codex://threads/'+id)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+other)
    link.addEventListener('click',event=>event.preventDefault(),{once:true})
    link.click()
    assert(q('#sessionPanel').hidden)
    assert.equal(requests.length,0)
    doc.session = {...original,currentId:other,currentTitle:'当前会话 · 12月29日 21:31 · 715b',
      history:[{id,title:title.slice(2)},{id:other,title:'重复项'}]}
    await poll()
    assert.equal(link.textContent,doc.session.currentTitle)
    assert.equal(link.href,'codex://threads/'+other)
    assert.equal(q('#historyButtons').childElementCount,1)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+id)
    doc.session.status = 'deleted'
    await poll()
    assert(!link.hidden && !link.hasAttribute('href'))
    doc.session = original
    await poll()
    assert(link.hidden && !link.hasAttribute('href'))
  })

  function trackSessionChange(t,captureNavigation=true) {
    const original = {...doc}, start=requests.length
    // Capture the app's protocol navigation without leaving the jsdom page.
    if (captureNavigation) globalThis.location=new URL(window.location.href)
    t.after(async()=>{
      globalThis.location=window.location
      if (!q('#sessionPanel').hidden) await click('#connection')
      if (!q('#notice').hidden) await click('#notice button')
      if (text()!==doc.text) { shortcut(); await wait(0) }
      delete doc.fallbackId
      Object.assign(doc,original)
      requests.splice(start)
      await poll()
    })
    return start
  }

  await t.test('历史会话跳转保留原侧栏的会话和权限，原生已跳转时不重复唤起 Codex',async t=>{
    trackSessionChange(t)
    t.after(()=>{delete doc.destination})
    const [a,b,c]=[1,2,3].map(i=>'01234567-89ab-cdef-0123-456789abcde'+i)
    const browserUrl='http://127.0.0.1/d/'+'C'.repeat(32)+'/'
    const openUrl='codex://threads/'+c+'?browserUrl='+encodeURIComponent(browserUrl)
    doc.session={currentId:b,pageId:b,status:'connected',kind:'readonly',history:[
      {id:a,title:'第一条',kind:'readonly'},{id:c,title:'第三条',kind:'ordinary'}
    ]}
    await poll()
    for (const native of [true,false]) {
      location.href=window.location.href
      doc.destination=native ? {browserUrl} : {openUrl}
      await click('#connection')
      q('#historyButtons [data-thread-id="'+c+'"] a').click()
      await wait(0)
      assert.equal(location.href,native ? window.location.href : openUrl)
      assert.equal(q('#connectionText').textContent,'只读保护')
      assert.equal(q('#currentThread').href,'codex://threads/'+b)
      assert.equal(q('#historyButtons [data-thread-id="'+c+'"] .session-permission').textContent,'沿用 Codex 原权限')
      assert.equal(requests.at(-1).currentId,b)
      assert.equal(requests.at(-1).threadId,c)
      await poll()
      assert.equal(q('#currentThread').href,'codex://threads/'+b)
    }
  })

  await t.test('旧版共用页可以新建或手选历史，不显示错误的当前权限',async t=>{
    trackSessionChange(t)
    t.after(()=>{delete doc.destination})
    const id='01234567-89ab-cdef-0123-456789abcdef'
    const next=id.slice(0,-1)+'1'
    doc.session={status:'offline',currentId:null,needsSelection:true,history:[
      {id,title:'我的草稿',kind:'readonly'},{id:next,title:'项目讨论',kind:'ordinary'}
    ]}
    doc.destination={openUrl:'codex://threads/'+id}
    await poll()
    assert.equal(q('#connectionText').textContent,'选择会话')
    await click('#connection')
    assert(q('#currentSession').hidden)
    assert.match(q('#sessionDesc').textContent,/请选择/)
    assert(!q('#newThread').hidden && !q('#newThread').disabled)
    for(const selector of ['#bindThread','#reconnect','#historyButtons .session-more']) {
      assert(q(selector).hidden && q(selector).disabled)
    }
    assert.equal(q('#historyButtons a').getAttribute('aria-disabled'),'false')
    q('#historyButtons a').click()
    await wait(0)
    assert.deepEqual(requests.at(-1),{route:'./session',documentId:doc.id,action:'restore',currentId:null,threadId:id})
    assert.equal(location.href,doc.destination.openUrl)
    assert.equal(q('#connectionText').textContent,'选择会话')
  })

  function sharedSidebar(t) {
    const start=trackSessionChange(t,false)
    const original=location.href
    const shared='/d/'+'S'.repeat(32)+'/'
    window.history.replaceState(null,'',shared)
    const history=[1,2,3].map(i=>({id:'01234567-89ab-cdef-0123-456789abcde'+i,
      title:'任务 '+i,kind:i===3?'ordinary':'readonly'}))
    doc.session={status:'offline',currentId:null,needsSelection:true,canDetect:true,history}
    const current=history[1]
    const matched={sessionPath:'/d/'+'M'.repeat(32)+'/',session:{status:'connected',
      pageId:current.id,currentId:current.id,kind:current.kind,history:history.filter(item=>item!==current)}}
    const hide=()=>{
      Object.defineProperty(document,'hidden',{configurable:true,value:true})
      document.dispatchEvent(new Event('visibilitychange'))
      delete document.hidden
    }
    t.after(()=>{
      window.history.replaceState(null,'',original)
      delete doc.detect
      delete doc.waitForState
      delete doc.destination
    })
    return {shared,matched,hide,attempts:()=>requests.slice(start).filter(r=>r.route==='./sessiondetect')}
  }

  await t.test('共用侧栏识别后原地切到专属地址，保留输入、焦点和撤销，忽略旧地址返回的轮询',async t=>{
    const {shared,matched,attempts}=sharedSidebar(t)
    const detection=Promise.withResolvers()
    doc.detect=()=>detection.promise
    window.history.replaceState(null,'',shared+'?formaPage='+'0'.repeat(32))
    const length=window.history.length
    await poll()
    const marker=new URLSearchParams(location.search).get('formaPage')
    assert.match(marker,/^[a-f0-9]{32}$/)
    assert.notEqual(marker,'0'.repeat(32))
    assert.equal(location.pathname,shared)
    assert.equal(q('#connectionText').textContent,'正在识别…')
    assert.deepEqual(attempts(),[{route:'./sessiondetect',marker,documentId:doc.id}])
    await click('#connection')
    q('#historyButtons .session-row:nth-child(2) a').focus()
    const stale=Promise.withResolvers()
    doc.waitForState=stale.promise
    await poll()
    append('待保存')
    detection.resolve(matched)
    await wait(0)
    assert.equal(location.pathname,matched.sessionPath)
    assert.equal(location.search,'')
    assert.equal(window.history.length,length)
    assert.equal(document.activeElement,q('#currentThread'))
    assert.equal(q('#currentThread').href,'codex://threads/'+matched.session.pageId)
    assert.equal(q('#connectionText').textContent,'只读保护')
    assert.equal(q('#historyButtons').childElementCount,2)
    assert(!q('#currentSession .session-more').hidden)
    assert.equal(text(),initial+'待保存')
    doc.session=matched.session
    stale.resolve()
    await wait(0)
    assert.equal(q('#connectionText').textContent,'只读保护')
    shortcut()
    await wait(0)
    assert.equal(doc.text,initial+'待保存')
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))
    assert.equal(text(),initial)
    assert.equal(attempts().length,1)
  })

  for (const [reason,hint] of Object.entries({
    inactive:/选择/, unavailable:/连接.*重试/, window:/等待.*窗口/,
    panel:/展开.*重试/, timeout:/超时.*重试/,
  })) {
    await t.test('前台共用页遇到 '+reason+'，按 1.5、3、6 秒重试，随后恢复 15 秒间隔',async t=>{
      const {matched,attempts}=sharedSidebar(t)
      const tick=foregroundTicks(t)
      doc.detect=()=>({matched:false,reason})
      await tick()
      assert.equal(attempts().length,1)
      assert.match(q('#sessionDesc').textContent,hint)
      assert.equal(q('#historyButtons a').getAttribute('aria-disabled'),'false')
      for (const [delay,count] of [[1,2],[2,3],[4,4],[10,5]]) {
        await tick(delay-1)
        assert.equal(attempts().length,count-1)
        if (count===5) doc.detect=()=>matched
        await tick()
        assert.equal(attempts().length,count)
      }
      assert.equal(new Set(attempts().map(a=>a.marker)).size,1)
      assert.equal(location.pathname,matched.sessionPath)
      assert.equal(q('#connectionText').textContent,'只读保护')
    })
  }

  for (const event of ['focus','visibilitychange']) {
    await t.test('共用页在后台不快速重试，收到 '+event+' 后立即识别',async t=>{
      const {matched,attempts,hide}=sharedSidebar(t)
      const tick=foregroundTicks(t)
      doc.detect=()=>({matched:false,reason:'background'})
      await tick()
      await tick(9)
      assert.equal(attempts().length,1)
      assert.match(q('#sessionDesc').textContent,/回到 Codex.*自动识别.*手动选择/)
      await tick()
      assert.equal(attempts().length,2)
      doc.detect=()=>matched
      if (event==='focus') await focusWindow()
      else { hide(); await poll() }
      assert.equal(attempts().length,3)
      assert.equal(location.pathname,matched.sessionPath)
      assert.equal(q('#connectionText').textContent,'只读保护')
    })
  }

  await t.test('共用页未收到焦点事件，轮询发现 Codex 回到前台时立即识别',async t=>{
    const {matched,attempts}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    doc.session.foregroundEpoch=0
    doc.detect=()=>({matched:false,reason:'background'})
    await tick(2)
    assert.equal(attempts().length,1)
    doc.session.foregroundEpoch=1
    doc.detect=()=>matched
    await tick()
    assert.equal(attempts().length,2)
    assert.equal(location.pathname,matched.sessionPath)
    assert.equal(q('#currentThread').href,'codex://threads/'+matched.session.currentId)
  })

  await t.test('Codex 回到前台时取消上次识别，旧会话的迟到结果不能覆盖新会话',async t=>{
    const {matched,attempts}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    const pending=Promise.withResolvers()
    let signal
    doc.session.foregroundEpoch=0
    doc.detect=s=>{signal=s;return pending.promise}
    await tick()
    assert(signal && !signal.aborted)
    doc.session.foregroundEpoch=1
    doc.detect=()=>matched
    await tick()
    assert(signal.aborted)
    assert.equal(attempts().length,2)
    const other=doc.session.history[2]
    pending.resolve({sessionPath:'/d/'+'O'.repeat(32)+'/',session:{...matched.session,
      pageId:other.id,currentId:other.id,kind:other.kind,history:doc.session.history.slice(0,2)}})
    await wait(0)
    assert.equal(location.pathname,matched.sessionPath)
    assert.equal(q('#currentThread').href,'codex://threads/'+matched.session.currentId)
    assert.equal(q('#connectionText').textContent,'只读保护')
  })

  await t.test('手选会话后 Codex 回到前台，旧共用页不能再自动选中其他会话',async t=>{
    const {shared,matched,attempts}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    doc.session.foregroundEpoch=0
    doc.detect=()=>({matched:false,reason:'background'})
    await tick()
    doc.destination={browserUrl:'http://127.0.0.1/d/'+'X'.repeat(32)+'/'}
    await click('#connection')
    q('#historyButtons a').click()
    await wait(0)
    assert.equal(requests.at(-1).route,'./session')
    assert.equal(requests.at(-1).threadId,doc.session.history[0].id)
    doc.detect=()=>matched
    doc.session.foregroundEpoch=1
    await tick()
    await focusWindow()
    await tick(10)
    assert.equal(attempts().length,1)
    assert.equal(location.pathname,shared)
    assert(q('#currentSession').hidden)
  })

  await t.test('前台共用页缺少权限时保持 60 秒间隔，不进行快速重试',async t=>{
    const {matched,attempts}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    doc.detect=()=>({matched:false,reason:'permission'})
    await tick()
    await tick(39)
    assert.equal(attempts().length,1)
    assert.equal(q('#connectionText').textContent,'选择会话')
    doc.detect=()=>matched
    await tick()
    assert.equal(attempts().length,2)
    assert.equal(location.pathname,matched.sessionPath)
  })

  await t.test('共用页核验未通过时停止自动重试，保留手动选择',async t=>{
    const {attempts,matched,shared}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    doc.session.foregroundEpoch=0
    doc.detect=()=>({matched:false,reason:'unverified'})
    await tick()
    doc.detect=()=>matched
    doc.session.foregroundEpoch=1
    await tick(11)
    window.dispatchEvent(new Event('focus'))
    await tick()
    assert.equal(attempts().length,1)
    assert.equal(location.pathname,shared)
    assert.equal(q('#connectionText').textContent,'选择会话')
    await click('#connection')
    assert.match(q('#sessionDesc').textContent,/归属或权限.*手动选择/)
    assert.equal(q('#historyButtons a').getAttribute('aria-disabled'),'false')
    await click('#connection')
  })

  await t.test('共用页在等待重试时断开，服务恢复后原页主动识别',async t=>{
    const {matched,attempts}=sharedSidebar(t)
    const tick=foregroundTicks(t)
    doc.detect=()=>({matched:false,reason:'inactive'})
    await tick(8)
    assert.equal(attempts().length,4)
    service.failNextState()
    await tick()
    assert(!q('#failure').hidden)
    doc.detect=()=>matched
    await tick()
    assert.equal(attempts().length,5)
    assert.equal(location.pathname,matched.sessionPath)
    assert(q('#failure').hidden)
  })

  await t.test('专属页重启后只轮询状态，核验中保留原会话，连接恢复后显示权限',async t=>{
    const start=trackSessionChange(t,false)
    const tick=foregroundTicks(t)
    const address=location.href
    const id='01234567-89ab-cdef-0123-456789abcdef'
    doc.session={currentId:id,pageId:id,status:'connected',kind:'readonly',history:[]}
    await tick()
    assert.equal(q('#connectionText').textContent,'只读保护')
    service.failNextState()
    await tick()
    assert(!q('#failure').hidden)
    doc.session.status='offline'
    doc.session.retrying=true
    await tick()
    assert.equal(q('#connectionText').textContent,'正在连接…')
    assert.equal(q('#currentThread').href,'codex://threads/'+id)
    assert(q('#failure').hidden)
    doc.session.status='connected'
    delete doc.session.retrying
    await tick()
    assert.equal(q('#connectionText').textContent,'只读保护')
    assert.equal(q('#currentThread').href,'codex://threads/'+id)
    assert.equal(location.href,address)
    assert.equal(requests.length,start)
  })

  await t.test('专属页聚焦或重新展开只在原地址读取状态，不触发识别或跳转',async t=>{
    const {matched,hide}=sharedSidebar(t)
    window.history.replaceState(null,'',matched.sessionPath)
    doc.session={...matched.session,canDetect:true,foregroundEpoch:0}
    await poll()
    const address=location.href
    const start=fetch.mock.calls.length
    doc.session.status='offline'
    doc.session.retrying=true
    doc.session.foregroundEpoch=1
    await focusWindow()
    assert.equal(q('#connectionText').textContent,'正在连接…')
    assert.equal(location.href,address)
    hide()
    doc.session.status='connected'
    delete doc.session.retrying
    await poll()
    assert.equal(q('#connectionText').textContent,'只读保护')
    await click('#connection')
    assert.equal(q('#currentThread').href,'codex://threads/'+matched.session.currentId)
    assert.equal(location.href,address)
    assert.deepEqual(fetch.mock.calls.slice(start).map(call=>call.arguments[0]),
      ['./state?visible=1','./state?visible=1'])
  })

  await t.test('无法识别时保留手选，缺少辅助功能权限给出说明，低频重试不闪烁',async t=>{
    const {shared,matched,attempts}=sharedSidebar(t)
    let now=Date.now()
    t.mock.method(Date,'now',()=>now)
    doc.detect=()=>({matched:false,reason:'permission'})
    await poll()
    assert.equal(q('#connectionText').textContent,'选择会话')
    await click('#connection')
    assert.match(q('#sessionDesc').textContent,/辅助功能.*手动选择/)
    assert.equal(q('#historyButtons a').getAttribute('aria-disabled'),'false')
    assert(q('#historyButtons .session-more').hidden)
    assert(q('#failure').hidden)
    await poll()
    window.dispatchEvent(new Event('focus'))
    assert.equal(attempts().length,1)
    const retry=Promise.withResolvers()
    doc.detect=()=>retry.promise
    now+=2000
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('focus'))
    assert.equal(attempts().length,2)
    assert.equal(q('#connectionText').textContent,'选择会话')
    retry.resolve({...matched,sessionPath:'https://example.invalid'+matched.sessionPath})
    await wait(0)
    assert.equal(location.pathname,shared)
    assert.equal(q('#connectionText').textContent,'选择会话')
    assert(!q('#sessionDesc').textContent.includes('辅助功能'))
    now+=16000
    doc.detect=()=>matched
    await poll()
    assert.equal(attempts().length,3)
    assert.equal(location.pathname,matched.sessionPath)
  })

  await t.test('共用页新建先保存当前篇，选权限时不被迟到的识别打断',async t=>{
    const {shared,matched,attempts}=sharedSidebar(t)
    const pending=Promise.withResolvers()
    let signal
    doc.detect=s=>{signal=s;return pending.promise}
    doc.destination={openUrl:'codex://threads/01234567-89ab-cdef-0123-456789abcde9'}
    await poll()
    append('补充说明')
    await click('#connection')
    await click('#newThread')
    assert(signal.aborted)
    pending.resolve(matched)
    await wait(0)
    assert.equal(location.pathname,shared)
    const mode='#newThreadPicker [data-kind="readonly"]'
    assert.equal(document.activeElement,q(mode))
    globalThis.location=new URL(window.location.href)
    await click(mode)
    assert.equal(requests.at(-2).route,'./save')
    assert.deepEqual(requests.at(-1),{route:'./session',action:'new',kind:'readonly',currentId:null,documentId:doc.id})
    assert.equal(location.href,doc.destination.openUrl)
    assert.equal(q('#connectionText').textContent,'选择会话')
    assert(q('#currentSession').hidden)
    doc.session.foregroundEpoch=1
    await poll()
    assert.equal(attempts().length,1)
  })

  for (const reason of ['取消工程选择','创建失败','核验被拒','保存失败']) {
    await t.test('共用页新建未完成时保留自动识别策略：'+reason,async t=>{
      const {shared,matched,attempts}=sharedSidebar(t)
      const denied=reason==='核验被拒'
      const saveFails=reason==='保存失败'
      const fetchState=globalThis.fetch
      let sent=0, rejectSave=saveFails
      t.mock.method(globalThis,'fetch',async (route,options)=>{
        if (route==='./save' && rejectSave) {
          rejectSave=false
          return Response.json({error:reason},{status:503})
        }
        if (route!=='./session') return fetchState(route,options)
        sent++
        if (reason==='取消工程选择') return Response.json({cancelled:true})
        return Response.json({error:reason},{status:503})
      })
      doc.detect=()=>({matched:false,reason:denied ? 'unverified' : 'background'})
      await poll()
      if (saveFails) append('补充')
      await click('#connection')
      await click('#newThread')
      await click('#newThreadPicker [data-kind="readonly"]')
      assert(!rejectSave)
      assert.equal(sent,saveFails ? 0 : 1)
      if (!q('#sessionPanel').hidden) await click('#connection')
      assert.equal(location.pathname,shared)
      doc.detect=()=>matched
      doc.session.foregroundEpoch=1
      await poll()
      assert.equal(attempts().length,denied ? 1 : 2)
      assert.equal(location.pathname,denied ? shared : matched.sessionPath)
    })
  }

  await t.test('隐藏、切换文档或手选会话取消识别，迟到结果不改变页面归属',async t=>{
    const {shared,matched,hide}=sharedSidebar(t)
    for (const action of ['hide','document','manual']) {
      const pending=Promise.withResolvers()
      let signal
      doc.detect=s=>{signal=s;return pending.promise}
      hide()
      await poll()
      assert(signal && !signal.aborted)
      if (action==='hide') hide()
      if (action==='document') {
        doc.id+='B'
        doc.detect=()=>({matched:false,reason:'unknown'})
        await poll()
      }
      if (action==='manual') {
        doc.destination={browserUrl:'http://127.0.0.1'+matched.sessionPath}
        await click('#connection')
        q('#historyButtons a').click()
        await wait(0)
        assert.equal(requests.at(-1).route,'./session')
      }
      assert(signal.aborted)
      pending.resolve(matched)
      await wait(0)
      assert.equal(location.pathname,shared)
      assert(q('#currentSession').hidden)
    }
  })

  await t.test('会话身份不一致时保留手选，恢复可见并核对成功后显示第三条会话的原权限',async t=>{
    const {shared,matched,hide}=sharedSidebar(t)
    const [, ,third]=doc.session.history
    doc.detect=()=>({...matched,session:{...matched.session,currentId:third.id}})
    await poll()
    assert.equal(location.pathname,shared)
    assert.equal(q('#connectionText').textContent,'选择会话')
    hide()
    doc.detect=()=>({...matched,session:{status:'connected',pageId:third.id,currentId:third.id,
      kind:third.kind,history:doc.session.history.slice(0,2)}})
    await poll()
    assert.equal(location.pathname,matched.sessionPath)
    assert.equal(q('#currentThread').href,'codex://threads/'+third.id)
    assert.equal(q('#connectionText').textContent,'沿用 Codex')
    assert.equal(q('#historyButtons .session-permission').textContent,'只读保护')
  })

  await t.test('独立窗口和专属页面不探测，保存进行中不改变请求路径',async t=>{
    const {shared,matched,attempts}=sharedSidebar(t)
    const pending=Promise.withResolvers()
    doc.detect=()=>pending.promise
    for (const surface of ['browser','files']) {
      window.history.replaceState(null,'',shared+'?surface='+surface)
      await poll()
      assert.equal(location.search,'?surface='+surface)
    }
    window.history.replaceState(null,'',shared)
    const session=doc.session
    doc.session={...matched.session,canDetect:true}
    await poll()
    assert.equal(attempts().length,0)
    doc.session=session
    await poll()
    assert.equal(attempts().length,1)
    const release=service.holdSave()
    append('正在保存')
    shortcut()
    await wait(0)
    pending.resolve(matched)
    await wait(0)
    release()
    await wait(0)
    assert.equal(location.pathname,shared)
    assert.equal(q('#connectionText').textContent,'选择会话')
    assert.equal(doc.text,initial+'正在保存')
  })

  await t.test('独立浏览器跟随本机工作台地址，拒绝外部地址和无效路径',async t=>{
    trackSessionChange(t)
    t.after(()=>{delete doc.destination})
    const currentId='01234567-89ab-cdef-0123-456789abcdef', id=currentId.slice(0,-1)+'2'
    doc.session={status:'connected',currentId,pageId:currentId,kind:'ordinary',history:[{id,title:'草稿',kind:'readonly'}]}
    await poll()
    const start=window.location.href+'?surface=browser'
    const valid='http://127.0.0.1/d/'+'D'.repeat(32)+'/'
    for(const url of [valid.replace('127.0.0.1','example.org'),valid+'state',valid]) {
      location.href=start
      doc.destination={browserUrl:url}
      await click('#connection')
      q('#historyButtons a').click()
      await wait(0)
      assert.equal(location.href,url===valid ? valid+'?surface=browser' : start)
      if (url!==valid) assert.match(q('#notice').textContent,/无法确认工作台地址/)
    }
  })

  await t.test('点击历史会话先保存文档，切换成功后打开对应的 Codex 会话，独立编辑时也可切换', async t => {
    trackSessionChange(t)
    const id = '01234567-89ab-cdef-0123-456789abcdef'
    const previous=id.slice(0,-4)+'abcd'
    const history = [{id, title:'会话 · 12月29日 17:03 · cdef'},
      {id:id+'?browserUrl=https://example.com', title:'无效编号'}]
    for (const currentId of [previous,null]) {
      const before=requests.length
      location.href=window.location.href
      doc.session = {currentId,currentTitle:'原会话',status:currentId?'connected':'offline',detached:!currentId,history}
      await poll()
      if (currentId) append('未保存的段落')
      await click('#connection')
      const link = q('#historyButtons a')
      assert(!q('#history').hidden)
      assert.equal(q('#history h2').textContent,'历史会话')
      assert.equal(q('#historyButtons').childElementCount,1)
      assert.equal(link.textContent,history[0].title)
      assert.equal(link.href,'codex://threads/'+id)
      const release=currentId && service.holdSave()
      try {
        const event=new MouseEvent('click',{bubbles:true,cancelable:true})
        link.dispatchEvent(event)
        assert(event.defaultPrevented)
        if (currentId) {
          await wait(0)
          assert.deepEqual(requests.slice(before).map(r=>r.route),['./save'])
          assert.equal(location.href,window.location.href)
        }
      } finally { if (release) release() }
      await wait(0)
      assert.deepEqual(requests.at(-1),{route:'./session',action:'restore',threadId:id,currentId,documentId:doc.id})
      assert.equal(requests.length-before,currentId?2:1)
      assert.equal(doc.text,initial+'未保存的段落')
      assert.equal(text(),doc.text)
      assert(q('#sessionPanel').hidden)
      assert.equal(q('#connectionText').textContent,'权限待核实')
      assert.equal(q('#currentThread').href,'codex://threads/'+id)
      assert.equal(q('#historyButtons a')?.href,currentId ? 'codex://threads/'+previous : undefined)
      assert.equal(location.href,'codex://threads/'+id+'?browserUrl=fixture')
    }
  })

  await t.test('历史会话切换失败时保留当前会话和正文，不跳转', async t=>{
    const start=trackSessionChange(t)
    const currentId='12345678-1234-4321-8765-123456789abc', id=currentId.slice(0,-4)+'715b'
    doc.session={...doc.session,currentId,history:[{id,title:'旧稿',unavailable:true}]}
    await poll()
    await click('#connection')
    q('#historyButtons a').click()
    await wait(0)
    assert.deepEqual(requests.slice(start),[{route:'./session',action:'restore',threadId:id,currentId,documentId:doc.id}])
    assert.equal(q('#currentThread').href,'codex://threads/'+currentId)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+id)
    assert.match(q('#notice').textContent,/所选会话暂时无法连接/)
    assert(q('#notice').classList.contains('warning'))
    assert.equal(location.href,window.location.href)
    assert.equal(text(),initial)
  })

  await t.test('历史切换失败提示目标和当前会话，成功后原会话进入历史，能按原编号切回来',async t=>{
    const start=trackSessionChange(t)
    const a='12345678-1234-4321-8765-123456780a41',b=a.slice(0,-4)+'715b'
    doc.session={...doc.session,currentId:a,kind:'ordinary',canReadLabels:true,history:[{id:b,title:'旧稿',kind:'readonly',unavailable:true}]}
    doc.labels=[{id:a,title:'工作台',project:'写作'},{id:b,title:'面试',project:'写作'}]
    t.after(()=>{delete doc.labels})
    await poll()
    await click('#connection')
    q('#historyButtons a').click()
    await wait(0)
    assert.match(q('#notice').textContent,/未能切换到「面试」，仍在「工作台」。所选会话暂时无法连接/)
    assert.equal(location.href,window.location.href)
    doc.session.history[0].unavailable=false
    await poll()
    for (const [current,chosen] of [[a,b],[b,a]]) {
      await click('#connection')
      assert.equal(q('#currentThread .session-name').textContent,doc.labels.find(s=>s.id===current).title)
      assert.equal(q('#currentThread .session-permission').textContent,current===a ? '沿用 Codex 原权限' : '只读保护')
      assert.equal(q('#connectionText').textContent,current===a ? '沿用 Codex' : '只读保护')
      assert.equal(q('#historyButtons .session-permission').textContent,chosen===a ? '沿用 Codex 原权限' : '只读保护')
      assert.equal(q('#sessionDesc').textContent,current===a ? '能否直接修改文件取决于 Codex 设置。' : '正文先审阅。建文件夹、保存文本素材无需确认。')
      assert(!q('#currentThread .session-current').hidden)
      assert(q('#historyButtons .session-current').hidden)
      assert.equal(q('#historyButtons').childElementCount,1)
      assert.equal(q('#historyButtons a').href,'codex://threads/'+chosen)
      q('#historyButtons a').click()
      await wait(0)
      assert.equal(q('#currentThread').href,'codex://threads/'+chosen)
      assert.equal(q('#historyButtons a').href,'codex://threads/'+current)
      assert(q('#notice').hidden)
      assert.equal(location.href,'codex://threads/'+chosen+'?browserUrl=fixture')
    }
    assert.deepEqual(requests.slice(start).filter(r=>r.route==='./session').map(r=>r.threadId),[b,b,a])
  })

  await t.test('当前与历史会话按需同步名称和工程，更新不丢失焦点或改变跳转', async t => {
    const original=doc.session, start=requests.length
    const id='01234567-89ab-cdef-0123-456789abcdef', currentId=id.slice(0,-4)+'1234'
    t.after(async()=>{
      if (!q('#sessionPanel').hidden) await click('#connection')
      doc.session=original
      delete doc.labels
      requests.splice(start)
      await poll()
    })
    doc.session={...original,currentId,history:[{id,title:'时间和编号'}],canReadLabels:true}
    doc.labels=[{id:currentId,title:'当前标题',project:null},{id,title:'初稿',project:'旅行'}]
    await poll()
    assert.equal(requests.length,start)
    await click('#connection')
    assert.equal(q('#currentThread .session-name').textContent,'当前标题')
    assert.equal(q('#currentThread small span').textContent,'未加入工程')
    const link=q('#historyButtons a')
    link.focus()
    assert.equal(link.querySelector('small span').textContent,'旅行')
    doc.labels[1].title='<b>终稿</b>'
    await poll()
    assert.equal(link.querySelector('.session-name').textContent,'<b>终稿</b>')
    assert(!link.querySelector('b'))
    doc.labels[1].project='工作'
    await poll()
    assert.equal(link.querySelector('small span').textContent,'工作')
    assert.equal(document.activeElement,link)
    assert.equal(link.href,'codex://threads/'+id)
    await click('#historyButtons .session-more')
    await click('#historyButtons .unbind-thread')
    assert.equal(q('#unbindTarget').textContent,'<b>终稿</b> · 工作')
    await click('#cancelUnbind')
    await click('#connection')
    const late=Promise.withResolvers()
    doc.labels=late.promise
    await click('#connection')
    await click('#connection')
    doc.labels=[{id,project:null}]
    await click('#connection')
    late.resolve([{id,title:'已过期的标题',project:'过期的工程'}])
    await wait(0)
    assert.equal(link.querySelector('.session-name').textContent,'时间和编号')
    assert.equal(link.querySelector('small span').textContent,'未加入工程')
    assert(requests.slice(start).every(r=>r.route==='./sessionlabels' && r.documentId===doc.id))
  })

  for (const history of [true,false]) {
    await t.test((history ? '有' : '没有')+'历史会话时，归档当前会话先保存文档，保留原页面供用户取消归档', async t => {
      const start=trackSessionChange(t)
      const currentId='01234567-89ab-cdef-0123-456789abcdef', id=currentId.slice(0,-1)+'1'
      const next={id,title:'继续写作'}
      doc.session={status:'connected',currentId,history:history ? [next] : [],canReadLabels:true}
      doc.labels=[{id:currentId,archived:false},...doc.session.history.map(item=>({...item,archived:false}))]
      t.after(()=>{delete doc.labels})
      await poll()
      append('未保存的句子')
      await click('#connection')
      await click('#currentSession .session-more')
      const release=service.holdSave()
      try {
        await click('#currentSession .archive-thread')
        assert.equal(requests.at(-1).route,'./save')
        assert.equal(location.href,window.location.href)
      } finally { release() }
      await wait(0)
      assert.deepEqual(requests.slice(start).map(r=>r.route).filter(r=>r!=='./sessionlabels'),['./save','./sessionarchive'])
      assert.equal(text(),initial+'未保存的句子')
      assert.equal(doc.text,text())
      assert(!q('#sessionPanel').hidden)
      assert.equal(document.activeElement,q('#currentSession .session-more'))
      assert.equal(q('#currentThread').href,'codex://threads/'+currentId)
      if (history) assert.equal(q('#historyButtons a').href,'codex://threads/'+id)
      assert.equal(location.href,window.location.href)
      assert.equal(q('#connectionText').textContent,'会话已归档')
      assert(q('#reconnect').hidden)
      assert(!q('#newThread').disabled)
      await click('#currentSession .session-more')
      assert.equal(q('#currentSession .archive-thread').textContent,'取消归档')
      await click('#currentSession .archive-thread')
      assert.equal(requests.at(-1).archived,false)
      assert.equal(location.href,window.location.href)
    })
  }

  await t.test('更多操作可直接归档和取消归档，保持文档、绑定及排序，失败时能重试', async t => {
    const original=doc.session, start=requests.length
    const ids=[1,2,3,4].map(n=>'01234567-89ab-cdef-0123-456789abcde'+n)
    const currentId=ids[0], history=ids.slice(1).map((id,i)=>({id,title:'讨论'+i}))
    const row=i=>'#historyButtons [data-thread-id="'+ids[i]+'"]'
    const toggle=selector=>click(selector+' .session-more')
    const archive=selector=>click(selector+' .archive-thread')
    const current='#currentSession'
    t.after(async()=>{
      if (!q('#sessionPanel').hidden) await click('#connection')
      if (!q('#notice').hidden) await click('#notice button')
      doc.session=original
      delete doc.labels
      delete doc.archiveError
      requests.splice(start)
      await poll()
    })
    doc.session={...original,currentId,history,canReadLabels:true}
    doc.labels=ids.map((id,i)=>({id,title:'稿件'+i,project:'写作',archived:i===3 ? undefined : false}))
    await poll()
    await click('#connection')
    assert(q(current+' .session-actions').hidden)
    await toggle(current)
    assert.equal(q(current+' .archive-thread').textContent,'归档会话')
    await toggle(row(3))
    assert(q(current+' .session-actions').hidden)
    assert(q(row(3)+' .archive-thread').disabled)
    assert(!q(row(3)+' .unbind-thread').disabled)
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    assert.equal(document.activeElement,q(row(3)+' .session-more'))
    assert(!q('#sessionPanel').hidden)
    await toggle(row(1))
    await archive(row(1))
    assert.equal(q('#historyButtons > div:last-child').dataset.threadId,ids[1])
    assert.equal(document.activeElement,q(row(1)+' .session-more'))
    await toggle(row(1))
    assert.equal(q(row(1)+' .archive-thread').textContent,'取消归档')
    await archive(row(1))
    assert.equal(q('#historyButtons > div').dataset.threadId,ids[1])
    await toggle(current)
    doc.archiveError='会话处理中'
    await archive(current)
    assert.equal(q(current+' [role=alert]').textContent,'会话处理中')
    assert(q('#currentThread .session-archive').hidden)
    delete doc.archiveError
    await archive(current)
    assert.match(q('#notice').textContent,/会话已归档/)
    assert(!q('#notice.warning'))
    assert(!q('#currentThread .session-archive').hidden)
    assert.equal(q('#currentThread').href,'codex://threads/'+currentId)
    assert.equal(text(),initial)
    assert.deepEqual(requests.slice(start).filter(r=>r.route!=='./sessionlabels'),
      [[1,true],[1,false],[0,true],[0,true]].map(([n,archived])=>({
        route:'./sessionarchive',documentId:doc.id,currentId,threadId:ids[n],target:n ? 'history' : 'current',archived
      })))
  })

  await t.test('当前和历史会话标识归档，未归档优先，状态变化时焦点、链接和解绑对象保持一致', async t => {
    const original=doc.session, start=requests.length
    const ids=Array.from({length:6},(_,i)=>'01234567-89ab-cdef-0123-456789abcde'+i)
    const titles=['当前','旧稿','正文','未知状态','往期','提纲']
    const history=ids.slice(1).map((id,i)=>({id,title:titles[i+1]}))
    const rows=()=>Array.from(document.querySelectorAll('#historyButtons a'))
    const order=()=>rows().map(a=>a.querySelector('.session-name').textContent)
    t.after(async()=>{
      if (!q('#sessionPanel').hidden) await click('#connection')
      doc.session=original
      delete doc.labels
      requests.splice(start)
      await poll()
    })
    doc.session={...original,currentId:ids[0],history,canReadLabels:true}
    doc.labels=ids.map((id,i)=>({id,title:titles[i],project:'稿件',archived:[true,true,false,undefined,true,false][i]}))
    await poll()
    await click('#connection')
    assert.equal(q('#currentThread .session-archive').textContent,'已归档')
    assert.match(q('#currentThread').getAttribute('aria-label'),/当前会话.*已归档/)
    assert.deepEqual(order(),['正文','提纲','未知状态','旧稿','往期'])
    assert.deepEqual(rows().map(a=>!a.querySelector('.session-archive').hidden),[false,false,false,true,true])
    const old=rows()[3]
    old.focus()
    doc.labels[0].archived=doc.labels[1].archived=false
    doc.labels[2].archived=true
    await poll()
    assert.deepEqual(order(),['旧稿','提纲','未知状态','正文','往期'])
    assert(q('#currentThread .session-archive').hidden)
    assert.equal(document.activeElement,old)
    assert.equal(old.href,'codex://threads/'+ids[1])
    assert.doesNotMatch(old.getAttribute('aria-label'),/已归档/)
    await click('#historyButtons > div:nth-child(4) .session-more')
    await click('#historyButtons > div:nth-child(4) .unbind-thread')
    assert.equal(q('#unbindTarget').textContent,'正文 · 已归档 · 稿件')
    await click('#cancelUnbind')
    assert(requests.slice(start).every(r=>r.route==='./sessionlabels'))
  })

  await t.test('解绑当前会话后跟随服务返回的可用会话，没有额外新建或恢复请求',async t=>{
    const start=trackSessionChange(t)
    const currentId='12345678-1234-4321-8765-123456789abc'
    const older=currentId.slice(0,-4)+'1234', next=currentId.slice(0,-4)+'5678'
    doc.session={...doc.session,currentId,history:[{id:older,title:'旧稿'},{id:next,title:'可用会话'}]}
    doc.fallbackId=next
    await poll()
    await click('#connection')
    await click('#currentSession .session-more')
    await click('#currentSession .unbind-thread')
    await click('#confirmUnbind')
    assert.deepEqual(requests.slice(start),[{route:'./unbind',documentId:doc.id,currentId,threadId:currentId,target:'current'}])
    assert.equal(q('#connectionText').textContent,'权限待核实')
    assert.equal(q('#currentThread').href,'codex://threads/'+next)
    assert.equal(q('#historyButtons').childElementCount,1)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+older)
    assert.doesNotMatch(q('#notice').textContent,/独立编辑/)
    assert.equal(location.href,'codex://threads/'+next+'?browserUrl=fixture')
    assert.equal(text(),initial)
  })

  await t.test('主动解绑最后一条会话后改用任务地址，保留文档和浏览器模式',async t=>{
    trackSessionChange(t)
    const old=window.location.href
    t.after(()=>{
      window.history.replaceState(null,'',old)
      delete doc.detachedPath
    })
    const id='12345678-1234-4321-8765-123456789abc'
    doc.session={status:'connected',kind:'readonly',currentId:id,pageId:id,history:[]}
    doc.detachedPath='/d/'+'T'.repeat(32)+'/'
    location.search='?surface=browser'
    await poll()
    await click('#connection')
    await click('#currentSession .session-more')
    await click('#currentSession .unbind-thread')
    await click('#confirmUnbind')
    assert.equal(window.location.pathname,doc.detachedPath)
    assert.equal(window.location.search,'?surface=browser')
    assert.equal(new URL('./save',document.baseURI).pathname,doc.detachedPath+'save')
    assert.equal(q('#connectionText').textContent,'独立编辑')
    assert(q('#currentSession').hidden)
    assert.equal(text(),initial)
    assert(!q('#connection').disabled)
  })

  await t.test('任务仍有绑定时区分连接中、连接失败和已删除，只有未绑定才显示独立编辑',async () => {
    const original=doc.session
    for (const [status,bound,label] of [
      ['connecting',true,'正在连接…'],['offline',true,'连接失败'],['deleted',true,'会话已删除'],
      ['archived',true,'会话已归档'],['offline',false,'独立编辑']
    ]) {
      doc.session={status,bound,history:[]}
      await poll()
      assert.equal(q('#connectionText').textContent,label)
    }
    doc.session={status:'offline',currentId:'12345678-1234-4321-8765-123456789abc',history:[]}
    await poll()
    assert.equal(q('#connectionText').textContent,'连接失败')
    doc.session=original
    await poll()
  })

  await t.test('取消解绑不提交，解绑历史会话不切换，其他会话暂不可用时保留关联', async t => {
    const original = doc.session, start = requests.length
    const currentId = '12345678-1234-4321-8765-123456789abc'
    const history = ['1234','5678'].map(suffix=>({
      id:currentId.slice(0,-4)+suffix,title:'会话 · 12月29日 18:00 · '+suffix,
    }))
    const openPanel = async () => { if (q('#sessionPanel').hidden) await click('#connection') }
    t.after(async () => {
      if (!q('#sessionPanel').hidden) await click('#connection')
      if (!q('#notice').hidden) await click('#notice button')
      requests.splice(start)
      doc.session = original
      await poll()
    })
    doc.session = {...original,currentId,history,url:'codex://threads/'+currentId}
    await poll()
    await openPanel()
    let navigated = false
    for (const link of document.querySelectorAll('#historyButtons a')) {
      link.addEventListener('click',event=>{ event.preventDefault(); navigated=true })
    }
    await click('#historyButtons .session-more')
    await click('#historyButtons .unbind-thread')
    assert(!q('#unbindPrompt').hidden)
    await click('#cancelUnbind')
    assert(q('#unbindPrompt').hidden)
    assert.equal(requests.length,start)
    await openPanel()
    await click('#historyButtons > div:nth-child(2) .session-more')
    await click('#historyButtons > div:nth-child(2) .unbind-thread')
    await click('#confirmUnbind')
    assert(!navigated)
    assert.deepEqual(requests.slice(start),[{route:'./unbind',documentId:doc.id,currentId,threadId:history[1].id,target:'history'}])
    await openPanel()
    assert.equal(q('#historyButtons').childElementCount,1)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+history[0].id)
    assert.equal(q('#connectionText').textContent,'权限待核实')
    await click('#currentSession .session-more')
    await click('#currentSession .unbind-thread')
    assert(!q('#unbindPrompt').hidden)
    await click('#confirmUnbind')
    assert.deepEqual(requests.slice(start+1),[{route:'./unbind',documentId:doc.id,currentId,threadId:currentId,target:'current'}])
    assert.equal(q('#connectionText').textContent,'连接失败')
    assert(q('#currentSession').hidden)
    assert.equal(q('#historyButtons a').href,'codex://threads/'+history[0].id)
    assert.equal(text(),initial)
  })

  await t.test('按名称搜索已有会话，取消不改绑，确认后只提交选中的会话和原任务确认',async t=>{
    const original=doc.session, start=requests.length
    const currentId='12345678-1234-4321-8765-123456789abc'
    doc.pickId='12345678-1234-4321-8765-123456781234'
    doc.session={status:'connected',currentId,history:[]}
    t.after(async()=>{
      if (!q('#sessionPanel').hidden) await click('#connection')
      delete doc.lookup
      delete doc.pickId
      doc.session=original
      requests.splice(start)
      await poll()
    })
    let response
    const old=new Promise(resolve=>{response=resolve})
    const candidate={title:'简历优化',project:'写作',key:'choice',boundTo:'求职',kind:'ordinary'}
    doc.lookup=({query})=>query==='简历' ? {items:[candidate]} : old
    await poll()
    await click('#connection')
    await click('#bindThread')
    assert.equal(document.activeElement,q('#bindSearch'))
    q('#bindSearch').value='简历'
    q('#bindSearch').dispatchEvent(new Event('input'))
    await wait(260)
    response({items:[]})
    await wait(0)
    const row=q('#bindResults button')
    assert.equal(row.querySelector('.session-name').textContent,'简历优化')
    assert.equal(row.querySelector('.session-permission').textContent,'沿用 Codex 原权限')
    assert.equal(row.querySelector('small span').textContent,'写作')
    assert.equal(row.querySelector('.bound-task').textContent,'已绑定「求职」')
    await click('#bindResults button')
    assert.match(q('#bindTitle').textContent,/改绑到「旅行手记」/)
    assert.match(q('#bindTarget').textContent,/沿用 Codex 原权限/)
    assert.match(q('#bindDetails').textContent,/求职/)
    assert.equal(document.activeElement,q('#cancelBind'))
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    assert.equal(document.activeElement,row)
    assert.equal(requests.filter(r=>r.route==='./bindsession').length,0)
    await click('#bindResults button')
    await click('#confirmBind')
    assert.deepEqual(requests.at(-1),{route:'./bindsession',documentId:doc.id,currentId,threadKey:'choice',transfer:true})
    assert.equal(document.activeElement,q('#connection'))
    assert.equal(doc.session.currentId,doc.pickId)
    assert.equal(text(),initial)
  })

  await t.test('独立编辑可从已有会话列表翻页绑定，关闭菜单不会提交',async t=>{
    const original=doc.session, start=requests.length
    doc.pickId='12345678-1234-4321-8765-123456781234'
    doc.session={status:'offline',currentId:null,detached:true,history:[]}
    doc.lookup=({cursor})=>cursor==='more' ?
      {items:[{key:'free',title:'面试准备',project:null,kind:'ordinary'}]} :
      {items:[],nextCursor:'more'}
    t.after(async()=>{
      if (!q('#sessionPanel').hidden) await click('#connection')
      delete doc.lookup
      delete doc.pickId
      doc.session=original
      requests.splice(start)
      await poll()
    })
    await poll()
    for (const submit of [false,true]) {
      await click('#connection')
      await click('#bindThread')
      await click('#bindMore')
      assert.match(q('#bindResults').textContent,/未加入工程/)
      await click('#bindResults button')
      if (!submit) {
        await click('#connection')
        assert.equal(doc.session.currentId,null)
        assert(q('#bindPicker').hidden)
      } else await click('#confirmBind')
    }
    assert.deepEqual(requests.filter(r=>r.route==='./bindsession'),[
      {route:'./bindsession',documentId:doc.id,currentId:null,threadKey:'free',transfer:false}
    ])
    assert.equal(q('#connectionText').textContent,'权限待核实')
  })

  await t.test('按 Esc 关闭会话面板后将焦点交回会话按钮', async () => {
    await click('#connection')
    q('#newThread').focus()
    document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))
    assert(q('#sessionPanel').hidden)
    assert.equal(document.activeElement,q('#connection'))
    assert.equal(q('#connection').getAttribute('aria-expanded'),'false')
  })

  await t.test('加载更多会话期间移回搜索框，迟到的结果只追加，不移动焦点',async t=>{
    trackSessionChange(t)
    const page=Promise.withResolvers()
    doc.lookup=({cursor})=>cursor ? page.promise : {items:[],nextCursor:'more'}
    t.after(()=>{delete doc.lookup})
    await click('#connection')
    await click('#bindThread')
    q('#bindMore').focus()
    await click('#bindMore')
    q('#bindSearch').focus()
    page.resolve({items:[{key:'late',title:'候选'}]})
    await wait(0)
    assert.match(q('#bindResults').textContent,/候选/)
    assert(document.activeElement===q('#bindSearch'))
  })

  await t.test('切换历史会话失败时不关闭已经重开的会话面板或抢走编辑焦点',async t=>{
    trackSessionChange(t)
    const id='01234567-89ab-cdef-0123-456789abcdef'
    doc.session={...doc.session,currentId:id,history:[{id:id.slice(0,-1)+'1',title:'另一条会话'}]}
    const fetchState=globalThis.fetch
    let pending
    t.mock.method(globalThis,'fetch',(route,options)=>route==='./session' ? pending.promise : fetchState(route,options))
    await poll()
    const results=[]
    for (const reopen of [true,false]) {
      await click('#connection')
      pending=Promise.withResolvers()
      q('#historyButtons a').focus()
      q('#historyButtons a').click()
      await wait(0)
      view.focus()
      if (reopen) await click('#connection')
      pending.resolve(Response.json({error:'模拟连接失败。'},{status:409}))
      await wait(0)
      results.push(reopen ? !q('#sessionPanel').hidden : view.hasFocus)
      if (!q('#sessionPanel').hidden) await click('#connection')
    }
    assert.deepEqual(results,[true,true])
    assert.match(q('#notice span').textContent,/模拟连接失败/)
  })

  await t.test('切换前保存期间改选历史会话，只请求最后选中的会话',async t=>{
    const start=trackSessionChange(t)
    const [currentId,a,b]=[1,2,3].map(n=>'01234567-89ab-cdef-0123-456789abcde'+n)
    doc.session={...doc.session,currentId,history:[{id:a,title:'甲'},{id:b,title:'乙'}]}
    await poll()
    append('待保存')
    const release=service.holdSave()
    await click('#connection')
    for (const link of document.querySelectorAll('#historyButtons a')) {
      link.focus()
      link.click()
      await wait(0)
    }
    release()
    await wait(0)
    assert.deepEqual(requests.slice(start).map(r=>r.threadId ?? r.route),['./save',b])
  })

  await t.test('三种模式共用原文和标题层级，源码始终保留全部标记', async () => {
    const lines = () => [...document.querySelectorAll('.cm-line')].map(line=>line.textContent).join('\n')
    const roles = () => [...document.querySelectorAll('.cm-line')].map(line=>line.className)
    const layout = roles()
    assert.equal(q('.md-h2').textContent, '次级标题')
    assert.equal(q('.md-strong').textContent, '加粗')
    await click('[data-mode=read]')
    assert(view.state.readOnly)
    assert.equal(view.scrollDOM.tabIndex,0)
    assert.equal(document.activeElement,view.scrollDOM)
    assert.deepEqual(roles(), layout)
    assert.equal(q('.md-h1').textContent, '一级标题')
    assert.equal(q('.md-strong').textContent, '加粗')
    await click('[data-mode=source]')
    assert(!view.state.readOnly)
    assert.equal(view.scrollDOM.tabIndex,-1)
    assert.deepEqual(roles(), layout)
    assert.equal(q('.md-h2').textContent, '## 次级标题')
    assert.equal(q('.md-strong').textContent, '**加粗**')
    assert.equal(lines(), initial)
    q('.cm-content').blur()
    await wait(0)
    assert.equal(lines(), initial)
    await click('[data-mode=edit]')
    assert.deepEqual(roles(), layout)
    assert.equal(q('.md-h2').textContent, '次级标题')
    assert.equal(q('.md-strong').textContent, '加粗')
    assert.equal(text(), initial)
    assert.equal(requests.length, 0)
  })
  await t.test('首行表格就地编辑单元格，阅读时只读，源码和代码围栏保持原样', async t => {
    const original = {...doc}, count = requests.length
    t.after(async () => {
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      Object.assign(doc, original)
      await poll()
    })
    const body = [
      '| 任务 | 负责人 | 进度 |', '| :--- | :---: | ---: |',
      '| **研发** | 小王 | `完成` |', '| A\\|B | | 25% |',
      '', '~~~', 'a | b', '--- | ---', '~~~', '', '表格之后',
    ].join('\n')
    Object.assign(doc, {id:'table', text:body, version:'table-test'})
    await poll()
    const checkTable = () => {
      assert.equal(view.contentDOM.querySelectorAll('table').length, 1)
      const table = q('#editor table')
      const labels = selector => [...table.querySelectorAll(selector)].map(cell => cell.textContent)
      assert.deepEqual(labels('thead > tr > th'), ['任务','负责人','进度'])
      assert.deepEqual([...table.rows[0].cells].map(cell => cell.style.textAlign), ['center','center','center'])
      assert.deepEqual(labels('tbody > tr > td'), ['研发','小王','完成','A|B','','25%'])
      assert.deepEqual([...table.rows[1].cells].map(cell => cell.style.textAlign), ['left','center','right'])
      return table
    }
    checkTable().rows[2].cells[2].click()
    await wait(0)
    const input = q('#editor table td textarea')
    assert.equal(document.activeElement, input)
    assert.equal(input.value, '25%')
    assert.equal(q('#editor table tbody td').textContent, '研发')
    assert(!view.contentDOM.textContent.includes('| :--- | :---: | ---: |'))
    input.blur()
    assert(!q('#editor table textarea'))
    checkTable()
    await click('button[data-mode=read]')
    assert(view.state.readOnly)
    checkTable().rows[1].cells[0].click()
    assert(q('#editor table'))
    assert(!q('#editor table textarea'))
    await click('button[data-mode=source]')
    assert(!q('#editor table'))
    assert.equal([...view.contentDOM.querySelectorAll('.cm-line')].map(line=>line.textContent).join('\n'),body)
    assert.equal(text(), body)
    assert.equal(requests.length, count)
  })
  await t.test('阅读表格按单元格定位选文，重开保留原位置，跨格提示改用源码', async t => {
    const original = {...doc}, start = requests.length
    const body = '周三\n\n| [**任务**](任务.md) | 时间 |\n| --- | --- |\n| A\\|B | 周三和周三 |\n| `A\\|B` | 周三 |'
    t.after(async () => {
      window.getSelection().removeAllRanges()
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      requests.splice(start)
      delete doc.comment
      delete doc.comments
      Object.assign(doc,original)
      await poll()
    })
    Object.assign(doc,{id:'table-comment',text:body,version:'table-comment',comments:{revision:0,items:[]}})
    doc.comment = async (route,{revision,items}) => {
      assert.equal(route,'./commentsave')
      assert.equal(revision,doc.comments.revision)
      return doc.comments = {revision:revision+1,items}
    }
    await poll()
    await click('[data-mode=read]')
    const cell = (r,c) => q('#editor table').rows[r].cells[c]
    async function select(node,from,end,to) {
      const s = window.getSelection()
      s.removeAllRanges()
      s.setBaseAndExtent(node,from,end,to)
      await click('[data-comment]')
    }
    const time = cell(1,1).firstChild
    await select(time,5,time,3)
    assert.equal(doc.comments.items[0].from,body.indexOf('和周三')+1)
    await click('#draftDone')
    await select(cell(0,0),0,cell(0,0),1)
    await click('#draftDone')
    await select(cell(1,0),0,cell(1,0),cell(1,0).childNodes.length)
    await click('#draftDone')
    await select(cell(2,0),0,cell(2,0),1)
    await click('#draftDone')
    const {items} = doc.comments
    assert.deepEqual(items.map(i=>i.text),['周三','任务','A|B','A|B'])
    assert.deepEqual(items.map(i=>i.source),['周三','任务','A\\|B','A\\|B'])
    for (const item of items) assert.equal(item.source,body.slice(item.from,item.to))
    await select(cell(1,0),0,time,2)
    assert.match(q('#notice span').textContent,/同一个单元格.*源码/)
    assert.equal(requests.length,start+4)
    assert.equal(text(),body)

    // Rebuild the table widget and check the actual ranges used by the highlighter.
    const saved = doc.comments
    window.getSelection().removeAllRanges()
    Object.assign(doc,{id:'table-empty',text:'另一篇',comments:{revision:0,items:[]}})
    await poll()
    const seen = []
    t.mock.method(window.Range.prototype,'getClientRects',function () {
      if (this.startContainer.parentElement?.closest('td,th')) seen.push(this.cloneRange())
      return []
    })
    Object.assign(doc,{id:'table-comment',text:body,comments:saved})
    await poll()
    await new Promise(resolve=>requestAnimationFrame(resolve))
    assert(seen.some(r=>r.startContainer===cell(1,1).firstChild && r.startOffset===3 && r.toString()==='周三'))
    assert(seen.some(r=>cell(0,0).contains(r.startContainer) && r.toString()==='任务'))
    assert(seen.some(r=>cell(2,0).contains(r.startContainer) && r.toString()==='A|B'))
    seen.length = 0
    await click('button[data-mode=edit]')
    await new Promise(resolve=>requestAnimationFrame(resolve))
    assert(seen.some(r=>r.startContainer===cell(1,1).firstChild && r.startOffset===3 && r.toString()==='周三'))
    assert.equal(requests.length,start+4)
  })
  await t.test('直接编辑表头和空单元格，Tab 双向切换，保存时保留原有排版并转义竖线', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      shortcut()
      await wait(0)
      requests.splice(start)
      Object.assign(doc, original)
      await poll()
    })
    const body = '计划\n\n| 任务 | 负责人 | 进度 |\n| :--- | :---: | ---: |\n| **研发** |  | 25% |\n\n备注'
    Object.assign(doc, {id:'cell', text:body, version:'cell-test'})
    await poll()
    const cell = (r,c) => q('#editor table').rows[r].cells[c]
    const type = value => {
      const input = document.activeElement
      assert(input.matches('table textarea'))
      input.value = value
      input.dispatchEvent(new Event('input', {bubbles:true}))
      assert.equal(document.activeElement, input)
    }
    const key = (key,shiftKey = false) =>
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key,shiftKey,bubbles:true,cancelable:true}))
    cell(0,0).click()
    assert.equal(document.activeElement, cell(0,0).querySelector('textarea'))
    type('工作内容')
    assert.equal(text(), body.replace('任务','工作内容'))
    key('Enter')
    assert.equal(cell(0,0).textContent,'工作内容')
    cell(1,1).click()
    assert.equal(document.activeElement.value,'')
    type('小王|小林')
    key('Tab')
    assert.equal(document.activeElement, cell(1,2).querySelector('textarea'))
    type('100%')
    key('Tab',true)
    assert.equal(document.activeElement, cell(1,1).querySelector('textarea'))
    document.activeElement.blur()
    assert.equal(cell(1,1).textContent,'小王|小林')
    assert.equal(cell(1,2).textContent,'100%')
    assert.equal(text().replace(/ *小王\\\|小林 */,'  '), body.replace('任务','工作内容').replace('25%','100%'))
    cell(1,1).click()
    const field = document.activeElement, before = text()
    assert.equal(field.value, '小王|小林')
    field.dispatchEvent(new Event('compositionstart',{bubbles:true}))
    type('xiao')
    key('Enter')
    assert.equal(text(),before)
    assert.equal(document.activeElement,field)
    field.value = '小王'
    field.dispatchEvent(new Event('compositionend',{bubbles:true}))
    assert(text().includes('| 小王 |'))
    key('Enter',true)
    type(field.value + '小林')
    assert(text().includes('| 小王<br>小林 |'))
    key('Escape')
    assert(cell(1,1).querySelector('br'))
    shortcut()
    await wait(0)
    assert.equal(requests.at(-1).route,'./save')
    assert.equal(doc.text,text())
  })
  await t.test('表格右键增删行列，保留转义内容和列对齐，保护表头、最后一列和阅读模式', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      shortcut()
      await wait(0)
      requests.splice(start)
      Object.assign(doc, original)
      await poll()
    })
    const body = '计划\n\n任务 | 进度\n:--- | ---:\n**A\\|B** | 25%\n复盘 | 80%\n\n备注'
    Object.assign(doc, {id:'table-menu', text:body, version:'table-menu-test'})
    await poll()
    const rows = () => q('#editor table').rows
    const cell = (r,c) => rows()[r].cells[c]
    const menu = () => q('.md-table-menu[role=menu]:not([hidden])')
    const context = target => target.dispatchEvent(new MouseEvent('contextmenu',
      {button:2, bubbles:true, cancelable:true, clientX:90, clientY:100}))
    const item = label => [...menu().querySelectorAll('[role=menuitem]')].find(b => b.textContent.trim() === label)
    function act(r,c,label) {
      assert.equal(context(cell(r,c)),false)
      const button = item(label)
      assert(button && !button.disabled,label)
      button.click()
      assert(!menu())
    }
    assert.equal(context(cell(0,0)),false)
    assert(item('在上方插入行').disabled)
    assert(item('删除行').disabled)
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
    assert(!menu())
    assert.equal(text(),body)
    act(1,0,'在左侧插入列')
    assert(text().includes('\n| --- |:--- | ---:\n'))
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'z',metaKey:true,bubbles:true}))
    assert.equal(text(),body)
    act(1,1,'在上方插入行')
    assert(cell(1,1).querySelector('textarea:focus'))
    assert.equal(cell(2,0).textContent,'A|B')
    act(2,0,'在下方插入行')
    assert(cell(3,0).querySelector('textarea:focus'))
    act(1,0,'删除行')
    assert.equal(rows().length,4)
    assert.equal(cell(3,0).textContent,'复盘')
    act(1,1,'在左侧插入列')
    assert(cell(1,1).querySelector('textarea:focus'))
    assert.equal(cell(1,2).textContent,'25%')
    assert.equal(cell(1,2).style.textAlign,'right')
    act(1,2,'在右侧插入列')
    assert(cell(1,3).querySelector('textarea:focus'))
    act(0,1,'删除列')
    assert.equal(cell(3,1).textContent,'80%')
    assert.equal(cell(3,1).style.textAlign,'right')
    assert(text().includes('**A\\|B**'))
    act(1,2,'删除列')
    act(1,1,'删除列')
    assert.equal(rows()[0].cells.length,1)
    assert.equal(context(cell(1,0)),false)
    assert(item('删除列').disabled)
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
    for (let i = rows().length - 1; i > 0; i--) act(1,0,'删除行')
    assert.equal(rows().length,1)
    assert.equal(cell(0,0).textContent,'任务')
    act(0,0,'在下方插入行')
    assert.equal(rows().length,2)
    assert(cell(1,0).querySelector('textarea:focus'))
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true}))
    assert(menu())
    shortcut()
    await wait(0)
    assert.equal(doc.text,text())
    assert(text().startsWith('计划\n\n') && text().endsWith('\n\n备注'))
    await click('button[data-mode=read]')
    assert(!menu())
    assert.equal(context(cell(1,0)),true)
    assert(!menu())
  })
  await t.test('表头始终居中，右键表头或数据格只调整当前列正文的对齐方式', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      shortcut()
      await wait(0)
      requests.splice(start)
      Object.assign(doc, original)
      await poll()
    })
    const body = '计划\n\n任务 | 负责人 | 进度\n:---- | --- | ---:\n**A\\|B** | 小林 | 25%\n复盘 |  | 80%\n\n备注'
    Object.assign(doc, {id:'table-align', text:body, version:'align-test'})
    await poll()
    const rows = () => q('#editor table').rows
    function align(rowIndex, current, next, expected) {
      rows()[rowIndex].cells[1].dispatchEvent(new MouseEvent('contextmenu',{button:2,bubbles:true,cancelable:true}))
      const buttons = [...document.querySelectorAll('.md-table-menu [role=menuitemradio]')]
      const label = button => button.getAttribute('aria-label')
      assert.deepEqual(buttons.filter(b => b.getAttribute('aria-checked') === 'true').map(label),[current])
      buttons.find(b => label(b) === next).click()
      assert(!q('.md-table-menu'))
      assert.deepEqual([...rows()[0].cells].map(c => c.style.textAlign),['center','center','center'])
      for (const row of [...rows()].slice(1)) {
        assert.deepEqual([...row.cells].map(c => c.style.textAlign),['left',expected,'right'])
      }
    }
    align(0,'左对齐','左对齐','left')
    assert.equal(text(),body)
    align(0,'左对齐','居中','center')
    assert.equal(text(),body.replace('| --- |','| :---: |'))
    align(1,'居中','右对齐','right')
    assert.equal(text(),body.replace('| --- |','| ---: |'))
    align(0,'右对齐','左对齐','left')
    assert.equal(text(),body.replace('| --- |','| :--- |'))
    shortcut()
    await wait(0)
    assert.equal(doc.text,text())
  })
  await t.test('自动列宽为短值保留一行，窄侧栏优先保留说明空间，不改变正文', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      Object.assign(doc,original)
      await poll()
    })
    const body = '| 进度 | 说明 | 截止日期 |\n| ---: | --- | --- |\n| 100% | 联调完成，下一步滚动发布 | 12 月 23 日 |'
    Object.assign(doc,{id:'table-auto',text:body,version:'auto-test'})
    await poll()
    async function measure(available) {
      const root = q('#editor .md-table-preview')
      const table = root.querySelector('table')
      const cells = [...table.rows[0].cells]
      // jsdom has no table layout. Simulate the browser's unwrapped widths.
      Object.defineProperty(root,'clientWidth',{value:available,configurable:true})
      cells.forEach((cell,i) => {
        cell.getBoundingClientRect = () => new DOMRect(0,0,table.style.width === 'max-content' ? [48,430,80][i] : 100,28)
      })
      root.dispatchEvent(new Event('load'))
      await new Promise(resolve => requestAnimationFrame(resolve))
      assert.equal(table.style.width,'')
      assert(!table.querySelector('colgroup'))
      return cells.map(c => c.style.width)
    }
    assert.deepEqual(await measure(520),['48px','','80px'])
    assert.deepEqual(await measure(260),['48px','',''])
    await click('button[data-mode=read]')
    assert.deepEqual(await measure(520),['48px','','80px'])
    assert.equal(text(),body)
    assert.equal(requests.length,start)
  })
  await t.test('拖动列宽只影响当前文档，阅读保留宽度，双击恢复自动布局，正文不变', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      Object.assign(doc, original)
      await poll()
    })
    const body = '| 任务 | 进度 |\n| --- | ---: |\n| 研发 | 25% |'
    Object.assign(doc, {id:'table-width', text:body, version:'width-test'})
    await poll()
    const handle = () => q('#editor .md-table-preview [role=separator]')
    const width = () => q('#editor colgroup col')?.style.width || ''
    for (const cell of q('#editor table').rows[0].cells) {
      cell.getBoundingClientRect = () => new DOMRect(cell.cellIndex * 100,0,100,28)
    }
    const pointer = (type,clientX) => handle().dispatchEvent(Object.assign(new MouseEvent(type,
      {clientX,buttons:type === 'pointerup' ? 0 : 1,bubbles:true,cancelable:true}),{pointerId:1,isPrimary:true}))
    pointer('pointerdown',100)
    pointer('pointermove',124)
    pointer('pointerup',124)
    assert.equal(width(),'124px')
    assert.equal(text(),body)
    await click('button[data-mode=read]')
    assert(!handle())
    assert.equal(width(),'124px')
    await click('button[data-mode=edit]')
    doc.id = 'table-width-other'
    await poll()
    assert.equal(width(),'')
    doc.id = 'table-width'
    await poll()
    assert.equal(width(),'124px')
    handle().dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true}))
    assert.equal(width(),'')
    assert.equal(text(),body)
    assert.equal(requests.length,start)
  })
  await t.test('表格排序固定表头，整列带上对齐和列宽，支持单步撤销和保存', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      if (q('#editor').dataset.mode !== 'edit') await click('button[data-mode=edit]')
      shortcut()
      await wait(0)
      requests.splice(start)
      Object.assign(doc,original)
      await poll()
    })
    const header = '| 任务 | 进度 |\n| :--- | ---: |'
    const first = '| **A\\|B** | 25% |', second = '| 复盘 | 80% |'
    const reordered = '| 进度 | 任务 |\n| ---: | :--- |\n| 80% | 复盘 |\n| 25% | **A\\|B** |'
    Object.assign(doc,{id:'table-order',text:[header,first,second].join('\n'),version:'order-test'})
    await poll()
    const press = (selector,key,metaKey=false) => q('#editor ' + selector)
      .dispatchEvent(new KeyboardEvent('keydown',{key,metaKey,bubbles:true,cancelable:true}))
    const widths = () => [...document.querySelectorAll('#editor colgroup col')].map(col => col.style.width)
    for (const cell of q('#editor table').rows[0].cells) {
      cell.getBoundingClientRect = () => new DOMRect(cell.cellIndex * 100,0,100,28)
    }
    press('[role=separator]','ArrowRight')
    const handle = q('#editor button[data-move-row]')
    const pointer = (type,clientY) => handle.dispatchEvent(Object.assign(new MouseEvent(type,
      {clientY,bubbles:true,cancelable:true}),{pointerId:1,isPrimary:true}))
    for (const row of q('#editor table').rows) {
      Object.defineProperty(row,'offsetTop',{value:row.rowIndex * 30})
      Object.defineProperty(row,'offsetHeight',{value:30})
    }
    pointer('pointerdown',45)
    pointer('pointermove',80)
    assert(!q('#editor .md-drop-row').hidden)
    assert.equal(text(),[header,first,second].join('\n'))
    press('button[data-move-row]','Escape')
    pointer('pointerup',80)
    assert.equal(text(),[header,first,second].join('\n'))
    pointer('pointerdown',45)
    pointer('pointermove',80)
    pointer('pointerup',80)
    assert.equal(text(),[header,second,first].join('\n'))
    press('button[data-move-column]','ArrowRight')
    assert.equal(text(),reordered)
    assert.deepEqual(widths(),['92px','108px'])
    press('.md-table-preview','z',true)
    assert.equal(text(),[header,second,first].join('\n'))
    assert.deepEqual(widths(),['108px','92px'])
    press('button[data-move-column]','ArrowRight')
    shortcut()
    await wait(0)
    assert.equal(doc.text,reordered)
    await click('button[data-mode=read]')
    assert(!q('#editor [data-move-row],#editor [data-move-column]'))
    assert.equal(q('#editor tbody td').style.textAlign,'right')
    assert.equal(q('#editor tbody strong').textContent,'A|B')
  })
  await t.test('同名列换位时，撤销和重做也能恢复各自的宽度', async t => {
    const original = {...doc}
    t.after(async () => {
      Object.assign(doc,original)
      await poll()
    })
    const body = '| 分数 | 分数 |\n| --- | --- |\n| 7 | 9 |'
    Object.assign(doc,{id:'equal-headers',text:body,version:'same-name-test'})
    await poll()
    for (const cell of q('#editor table').rows[0].cells) {
      cell.getBoundingClientRect = () => new DOMRect(cell.cellIndex * 100,0,100,28)
    }
    const press = (selector,key,options) => q('#editor .md-table-preview' + selector)
      .dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}))
    const first = () => q('#editor col').style.width
    press(' [role=separator]','ArrowRight')
    press(' button[data-move-column]','ArrowRight')
    assert.equal(first(),'92px')
    assert.equal(q('#editor tbody td').textContent,'9')
    press('','z',{metaKey:true})
    assert.equal(first(),'108px')
    assert.equal(text(),body)
    press('','z',{metaKey:true,shiftKey:true})
    assert.equal(first(),'92px')
    press('','z',{metaKey:true})
    assert.equal(text(),body)
  })
  await t.test('无外框表格保留网址、换行与空格，链接使用本地预览，HTML 不执行', async t => {
    const original = {...doc}
    t.after(async () => {
      await click('button[data-mode=edit]')
      Object.assign(doc, original)
      await poll()
    })
    const body = [
      '名称 | 说明', '--- | ---',
      '[**文档**](说明.md "本地") | 甲<br />乙',
      'https://example.org | <img src="https://example.org/photo">',
      '仅一列 |',
    ].join('\n')
    Object.assign(doc, {id:'table-links', text:body, version:'table-links-test'})
    await poll()
    const rows = () => q('#editor table').rows
    const cell = rows()[1].cells[0]
    assert.equal(cell.textContent, '文档')
    assert(!cell.querySelector('a'))
    cell.querySelector('button.md-link strong').click()
    const source = cell.querySelector('textarea')
    assert.equal(source.value,'[**文档**](说明.md "本地")')
    assert.equal(source.selectionStart,source.value.indexOf(' "本地"'))
    source.blur()
    cell.click()
    assert.equal(document.activeElement, rows()[1].cells[0].querySelector('textarea'))
    document.activeElement.blur()
    assert.equal(rows()[1].cells[0].textContent,'文档')
    await click('button[data-mode=read]')
    const link = q('#editor table a')
    assert.equal(link.getAttribute('href'), '#fileViewer')
    assert.equal(Number(link.dataset.fileAt), body.indexOf('[**文档**]'))
    assert.equal(link.querySelector('strong').textContent,'文档')
    assert(rows()[1].cells[1].querySelector('br'))
    assert.equal(rows()[2].cells[0].textContent,'https://example.org')
    assert(!q('#editor table img'))
    assert.match(rows()[2].cells[1].textContent,/^<img src=/)
    assert.equal(rows()[3].cells[1].textContent,'')
    assert.equal(text(),body)
  })
  await t.test('代码块逐块复制原文，保留缩进、空行及末尾换行', async t => {
    const original = {...doc}
    const code = '  a  \n\n\tb < c\n'
    const body = '`inline`\n\n~~~js\nfirst\n~~~\n```txt\n' + code + '```\n\n    x\n      y'
    Object.assign(doc,{text:body,version:'copy-test'})
    await poll()
    const write = t.mock.fn(async()=>{})
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:write}})
    t.after(() => { delete navigator.clipboard })
    for (const mode of ['edit','read','source']) {
      await click('button[data-mode='+mode+']')
      const buttons = document.querySelectorAll('#editor button.md-copy')
      assert.equal(buttons.length,3)
      const lines = [...view.contentDOM.querySelectorAll('.md-fence')]
      const edges = lines.filter(line=>line.classList.contains('md-fence-edge'))
      assert.deepEqual(edges.map(line=>lines.indexOf(line)),mode === 'source' ? [] : [0,2,3,7])
      for (const index of [1,0,2]) {
        const button = buttons[index]
        assert.equal(button.textContent,'')
        if (mode === 'edit') {
          assert.equal(button.getAttribute('aria-label'),'复制')
          assert(button.querySelector('svg[aria-hidden=true] rect'))
        }
        button.click()
        await wait(0)
        assert(!button.querySelector('rect'))
        assert(button.querySelector('svg path'))
        assert.equal(write.mock.calls.at(-1).arguments[0],['first\n',code,'x\n  y'][index])
        assert.equal(button.getAttribute('aria-label'),'已复制')
      }
      assert.equal(text(),body)
    }
    write.mock.mockImplementationOnce(async()=>{throw new Error('denied')})
    await click('.md-copy')
    assert.equal(q('.md-copy').getAttribute('aria-label'),'复制失败')
    assert(q('.md-copy svg circle'))
    await click('button[data-mode=edit]')
    Object.assign(doc,original)
    await poll()
  })
  await t.test('图片就地预览，点击编辑源码，移出恢复，加载失败仍可编辑', async () => {
    const original = {...doc}
    const path = 'docs/架构 图.svg'
    const line = '![架构图](<' + path + '> "说明")'
    const body = '# 标题\n\n' + line + '\n\n[普通链接](docs/a.html)'
    Object.assign(doc, {text:body, images:[[path,'image-id']], version:'image-test'})
    await poll()
    const image = () => q('.md-image img')
    assert.equal(image().alt, '架构图')
    assert.equal(image().getAttribute('src'), './image?id=image-id')
    assert.equal(q('.md-link').textContent,'普通链接')
    await click('button.md-image')
    assert.equal(view.state.selection.main.head,body.indexOf(path) + path.length)
    assert.equal(image(),null)
    assert(q('.cm-content').textContent.includes(line))
    view.dispatch({selection:{anchor:body.length}})
    image().dispatchEvent(new Event('error'))
    assert.match(q('.md-image-error').textContent,/图片加载失败/)
    await click('button.md-image-error')
    assert(q('.cm-content').textContent.includes(line))
    await click('[data-mode=read]')
    assert(image())
    assert(!q('button.md-image'))
    await click('[data-mode=source]')
    assert(!image())
    assert.equal(text(),body)
    assert.equal(requests.length,0)
    await click('[data-mode=edit]')
    Object.assign(doc,original,{images:undefined})
    await poll()
  })
  await t.test('双击以点击位置为中心放大，关闭后不触发单击，单击仍定位源码', async t => {
    const original = {...doc}
    t.after(async () => {
      Object.assign(doc,original,{images:undefined})
      await poll()
    })
    const path = 'docs/diagram.svg'
    const body = '# 标题\n\n![架构图](' + path + ')'
    Object.assign(doc, {text:body, images:[[path,'diagram']], version:'zoom-test'})
    await poll()
    view.dispatch({selection:{anchor:0}})
    const image = q('.md-image img'), dialog = q('#imageViewer'), area = q('#imageViewport')
    // jsdom doesn't load images or implement modal layout.
    Object.defineProperties(image, {naturalWidth:{value:1000}, naturalHeight:{value:500}})
    image.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200)
    Object.defineProperties(area, {clientWidth:{value:400}, clientHeight:{value:600}})
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    image.dispatchEvent(new Event('load'))
    const mouse = (type,detail) => image.dispatchEvent(new MouseEvent(type,
      {bubbles:true, detail, clientX:250, clientY:120}))
    const head = view.state.selection.main.head
    mouse('click',1)
    mouse('click',2)
    mouse('dblclick',2)
    assert(dialog.open)
    assert.equal(q('#imageViewport img').src,image.src)
    assert.equal(q('#imageSize').textContent,'125%')
    assert.equal(area.scrollLeft,550)
    await click('#zoomIn')
    assert.equal(q('#imageSize').textContent,'150%')
    await click('#fitImage')
    assert.equal(q('#imageSize').textContent,'40%')
    await click('#closeImage')
    await wait(350)
    assert(!dialog.open)
    assert.equal(view.state.selection.main.head,head)
    assert.equal(q('.md-image img'),image)
    mouse('click',1)
    await wait(350)
    assert.equal(view.state.selection.main.head,body.indexOf(path) + path.length)
    assert.equal(q('.md-image'),null)
    assert.equal(text(),body)
    assert.equal(requests.length,0)
  })
  await t.test('侧边栏双击编辑图片或单击阅读图片，只请求独立窗口，保持正文原位', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      await click('button[data-mode=edit]')
      Object.assign(doc,original,{images:undefined,imageWindow:undefined})
      await poll()
    })
    const body = '# 标题\n\n![图](图.svg)'
    Object.assign(doc,{text:body,images:[['图.svg','svg']],imageWindow:true,version:'window-test'})
    await poll()
    view.dispatch({selection:{anchor:1}})
    for (const type of ['dblclick','click']) {
      if (type === 'click') await click('button[data-mode=read]')
      const image = q('#editor .md-image img')
      Object.defineProperties(image,{naturalWidth:{value:1026},naturalHeight:{value:522}})
      image.dispatchEvent(new Event('load'))
      image.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,detail:type==='click'?1:2}))
      await wait(0)
      assert(!q('#imageViewer').open)
      assert.equal(view.state.selection.main.head,1)
      assert.equal(text(),body)
    }
    const request = {route:'./imagewindow',documentId:doc.id,imageId:'svg'}
    assert.deepEqual(requests.slice(start),[request,request])
  })
  await t.test('侧边栏的 HTML 链接直接请求独立预览，正文没有弹层或光标跳动', async t => {
    const original = {...doc}, start = requests.length
    t.after(async () => {
      await click('button[data-mode=edit]')
      Object.assign(doc,original,{imageWindow:undefined})
      await poll()
    })
    const body = '# 文档\n\n[架构图](docs/架构.html)'
    Object.assign(doc,{text:body,imageWindow:true,version:'file-window-test'})
    await poll()
    view.dispatch({selection:{anchor:1}})
    const modal = q('#fileViewer')
    let shown = false
    modal.showModal = () => { shown = true }
    q('#editor button.md-link').dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,detail:2}))
    await wait(0)
    await click('button[data-mode=read]')
    q('#editor a.md-link').click()
    await wait(0)
    const req = {route:'./previewlink',at:body.indexOf('[架构图]'),documentId:doc.id,version:doc.version,window:true}
    assert.deepEqual(requests.slice(start),[req,req])
    assert(!shown)
    assert.equal(view.state.selection.main.head,1)
    assert.equal(text(),body)
  })
  await t.test('侧栏支持原生窗口时仍在页内阅读 Markdown，逐级返回后保留正文', async t => {
    const original = {...doc}, dialog = q('#fileViewer')
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    t.after(async () => {
      if (dialog.open) dialog.close()
      await click('[data-mode=edit]')
      Object.assign(doc,original,{imageWindow:undefined,preview:undefined})
      await poll()
    })
    const body = '# Forma\n\n[使用指南目录](docs/guide/README.md)'
    Object.assign(doc,{text:body,imageWindow:true,version:'inline-guide',preview:({source})=>
      Response.json(source ? {kind:'markdown',id:'chapter',name:'章节.md',text:'# 章节'} :
        {kind:'markdown',id:'guide',name:'README.md',text:'[章节](章节.md)'})})
    await poll()
    await click('[data-mode=read]')
    q('#editor a.md-link').click()
    await wait(5)
    assert(dialog.open)
    assert.equal(q('#fileReader .cm-content').getAttribute('contenteditable'),'false')
    q('#fileReader a.md-link').click()
    await wait(5)
    assert.equal(requests.at(-1).source,'guide')
    assert.equal(q('#fileCaption').textContent,'章节.md')
    await click('#backFile')
    assert.equal(q('#fileCaption').textContent,'README.md')
    await click('#closeFileViewer')
    assert.equal(text(),body)
  })
  await t.test('阅读时单击图片放大，单击链接只读展示文件，返回正文后保留位置', async t => {
    const original = {...doc}
    const preview = q('#fileViewer'), zoom = q('#imageViewer')
    for (const dialog of [preview,zoom]) {
      dialog.showModal = () => { dialog.open = true }
      dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    }
    t.after(async () => {
      if (zoom.open) zoom.close()
      if (preview.open) preview.close()
      await click('[data-mode=edit]')
      Object.assign(doc,original,{images:undefined})
      await poll()
    })
    const body = '# 标题\n\n![图片](图.svg)\n\n[查看](docs/说明.md)'
    Object.assign(doc, {text:body, images:[['图.svg','svg']], version:'read-test'})
    await poll()
    view.dispatch({selection:{anchor:1}})
    assert(!q('#editor a.md-link'))
    await click('[data-mode=read]')
    const image = q('#editor .md-image img')
    Object.defineProperties(image, {naturalWidth:{value:1000},naturalHeight:{value:500}})
    image.dispatchEvent(new Event('load'))
    image.click()
    assert(zoom.open)
    await click('#closeImage')
    const link = q('#editor a.md-link')
    assert.equal(link.textContent,'查看')
    link.click()
    await wait(5)
    assert(preview.open)
    assert.deepEqual(requests.at(-1),{route:'./previewlink',documentId:doc.id,version:doc.version,at:body.indexOf('[查看]')})
    assert.equal(q('#fileCaption').textContent,'说明.md')
    assert.equal(q('#fileReader .md-h1').textContent,'文件内容')
    assert.equal(q('#fileReader .cm-content').getAttribute('contenteditable'),'false')
    await click('#closeFileViewer')
    assert(!q('#fileReader .cm-editor'))
    assert.equal(view.state.selection.main.head,1)
    assert.equal(text(),body)
    await click('[data-mode=source]')
    assert(!q('#editor a.md-link'))
  })
  await t.test('编辑模式单击链接定位路径，双击只预览文件，同一行可独立操作', async t => {
    const original = {...doc}, count = requests.length
    const dialog = q('#fileViewer')
    dialog.showModal = () => { dialog.open = true }
    dialog.close = () => { dialog.open = false; dialog.dispatchEvent(new Event('close')) }
    t.after(async () => {
      if (dialog.open) dialog.close()
      Object.assign(doc,original)
      await poll()
    })
    const body = '[甲](a.md) · [乙](<docs/说明 文件.md>)\n\n正文'
    Object.assign(doc,{id:'links',text:body,version:'links-test'})
    await poll()
    const buttons = () => view.contentDOM.querySelectorAll('button.md-link')
    const mouse = (button, type, detail) => button.dispatchEvent(new MouseEvent(type,
      {bubbles:true,cancelable:true,detail}))
    assert.equal(buttons().length,2)
    mouse(buttons()[1],'click',1)
    await wait(350)
    assert.equal(view.state.selection.main.head,body.indexOf('>'))
    assert(view.contentDOM.textContent.includes('[乙](<docs/说明 文件.md>)'))
    assert.equal(requests.length,count)
    const first = buttons()[0]
    assert.equal(first.textContent,'甲')
    mouse(first,'click',1)
    mouse(first,'click',2)
    mouse(first,'dblclick',2)
    await wait(10)
    assert(dialog.open)
    assert.equal(q('#fileCaption').textContent,'说明.md')
    assert.deepEqual(requests.slice(count),[{route:'./previewlink',documentId:doc.id,version:doc.version,at:0}])
    await click('#closeFileViewer')
    await wait(350)
    assert.equal(view.state.selection.main.head,body.indexOf('>'))
    view.dispatch({selection:{anchor:body.length}})
    assert.equal(buttons().length,2)
    assert.equal(text(),body)
  })
  await t.test('中文输入触发自动保存，HTML 只呈现为文本', async () => {
    append('\n\n<img src="https://example.com/photo">')
    await wait(600)
    // CodeMirror inserts its own empty widget buffers between styled ranges.
    assert(!q('.cm-content img[src]'))
    assert(q('.cm-content').textContent.includes('<img src='))
    assert.equal(doc.text, text())
    assert.equal(requests.at(-1).route, './save')
  })
  await t.test('保存未完成时继续打字，多次手动保存不重复提交', async () => {
    const count = requests.length
    const release = service.holdSave()
    append('第一段')
    shortcut()
    append('第二段')
    shortcut()
    shortcut()
    release()
    await wait(30)
    assert.equal(doc.text, text())
    assert(doc.text.endsWith('第一段第二段'))
    assert.equal(requests.length - count, 2)
  })
  await t.test('保存期间续写并再次保存，首次保存冲突时保留续写和磁盘改稿', async () => {
    const before = text()
    const release = service.holdSave()
    append('第一段')
    shortcut()
    assert.equal(q('#save span').textContent, '保存中…')
    append('续写')
    const queued = q('#save').onclick()
    service.external()
    const disk = doc.text
    release()
    await queued
    assert.equal(text(), before + '第一段续写')
    assert.equal(doc.text, disk)
    assert(!q('#changed').hidden)
    assert.equal(q('#save span').textContent, '冲突')
    assert.equal(q('#diskText').textContent, disk)
    q('#reload').click()
    assert.equal(text(), disk)
  })
  await t.test('外部变更时暂停自动保存，明确覆盖或放弃后恢复', async () => {
    append('未保存内容')
    service.external()
    const remoteVersion = doc.version
    await poll()
    assert(!q('#changed').hidden)
    await wait(550)
    assert.equal(doc.version, remoteVersion)
    assert.equal(q('#diskText').textContent, doc.text)
    await click('#overwrite')
    assert.equal(requests.at(-1).version, remoteVersion)
    assert.equal(doc.text, text())
    append('选择放弃')
    service.external()
    shortcut()
    await wait(10)
    assert(!q('#changed').hidden)
    await click('#reload')
    assert.equal(doc.text, text())
    assert(!text().includes('选择放弃'))
  })
  await t.test('覆盖等待期间不能载入旧版本或再次覆盖，续写仍可正常保存', async () => {
    append('确认覆盖')
    service.external()
    await poll()
    const release = service.holdSave()
    const count = requests.length
    const intended = text()
    q('#overwrite').click()
    assert.equal(q('#save span').textContent,'保存中…')
    assert(q('#reload').disabled && q('#overwrite').disabled)
    append('等待中续写')
    q('#reload').click()
    q('#overwrite').click()
    release()
    await wait(30)
    assert.equal(text(), intended + '等待中续写')
    assert.equal(doc.text, intended)
    assert.equal(requests.length - count, 1)
    await click('#save')
    assert.equal(doc.text, text())
  })
  await t.test('覆盖失败保留冲突，说明原因并允许重新确认', async t => {
    append('稍后再试')
    service.external()
    await poll()
    const disk = doc.text
    const original = fetch
    let fail = true
    t.mock.method(globalThis,'fetch',(route,options) => route==='./save' && fail
      ? Response.json({error:'只读文档'},{status:403}) : original(route,options))
    await click('#overwrite')
    const reason = q('#failure').textContent
    assert.equal(doc.text,disk)
    assert(!q('#changed').hidden && q('#retry').hidden)
    fail = false
    await click('#overwrite')
    assert.equal(doc.text,text())
    assert(q('#changed').hidden && q('#failure').hidden)
    assert.match(reason,/只读文档/)
  })
  await t.test('紧凑审阅只收起对照区旁的空行，保留建议、正文和源码中的换行', async () => {
    const original = text()
    const before = '## 次级标题'
    const after = '## 新标题\n\n  保留缩进'
    const count = requests.length
    doc.suggestions = [edit(before, after)]
    await poll()
    await click('#pending')
    assert(q('#prefix').textContent.endsWith('(https://example.com/)'))
    assert(q('#suffix').textContent.startsWith('写作内容'))
    assert.equal(q('#original').textContent,before)
    assert.equal(q('#proposed').textContent,after)
    await click('#done')
    await click('button[data-mode=source]')
    assert.equal(text(),original)
    assert.equal(doc.text,original)
    assert.equal(requests.length,count)
    await click('button[data-mode=edit]')
  })
  await t.test('链式重叠的独立端点不误报正文变更，不随全部接受写入', async () => {
    const original = text()
    doc.suggestions = [
      {...edit('一级','首级'),conflict:true,textConflict:false},
      {...edit('级标','旧稿'),conflict:true,textConflict:false,latestId:'标题'},
      {...edit('标题','新版'),conflict:true,textConflict:false,latestId:'标题',olderIds:['级标']},
    ]
    await poll()
    await click('#pending')
    assert.match(q('#clash').textContent,/重叠/)
    assert(q('#keepLatest').hidden && q('#localBlock').hidden)
    assert(q('#acceptAll').disabled)
    await click('#done')
    assert.equal(doc.text,original)
  })
  await t.test('单条接受失败时标明警告，保留原文与审阅操作', async t => {
    const original=text()
    const fetchState=globalThis.fetch
    t.mock.method(globalThis,'fetch',(route,options)=>route==='./decide'
      ? Response.json({error:'写入失败'},{status:500}) : fetchState(route,options))
    doc.suggestions=[edit('一级标题','新标题')]
    await poll()
    await click('#pending')
    await click('#accept')
    t.after(async()=>{
      await click('#notice button')
      await click('#done')
    })
    assert.equal(q('#notice span').textContent,'写入失败')
    assert(q('#notice.warning'))
    assert.equal(text(),original)
    assert(!q('#review').hidden && !q('#accept').disabled)
  })
  await t.test('建议返回不打断写作，逐条拒绝，全部接受跳过冲突', async () => {
    doc.suggestions = []
    doc.taskPendingCount = 12
    await poll()
    assert.equal(q('#pendingCount').textContent,'0')
    assert.equal(q('#taskPendingCount').textContent,'12')
    assert(!q('#taskPending').disabled && !q('#taskPending').hidden)
    doc.taskPendingCount = 15
    doc.suggestions = [edit('一级标题','新标题'),edit('次级标题','子标题'),edit('历史内容','建议正文','写作内容')]
    await poll()
    assert.equal(q('#pendingCount').textContent,'3')
    assert.equal(q('#announcements').textContent,'本篇待审 3 条，全部文档待审 15 条')
    assert.equal(q('#taskPendingCount').textContent,'15')
    delete doc.taskPendingCount
    assert(q('#review').hidden)
    await click('#pending')
    assert(!q('#review').hidden)
    assert.equal(document.activeElement,q('#comparison'))
    await click('#nextButton')
    assert.equal(q('#original').textContent, '次级标题')
    await click('#previous')
    await click('#reject')
    assert.equal(document.activeElement,q('#comparison'))
    assert(!text().includes('新标题'))
    doc.warning='关键决策索引未更新。'
    await click('#acceptAll')
    assert.deepEqual(requests.at(-1).ids, ['次级标题'])
    assert.equal(q('#notice.warning span').textContent,doc.warning)
    assert.ok(!q('#notice').hidden && q('#failure').hidden)
    delete doc.warning
    await click('#notice button')
    assert(text().includes('子标题'))
    assert(!text().includes('建议正文'))
    assert.equal(q('#local').textContent, '写作内容')
    await click('#accept')
    assert.equal(requests.at(-1).confirmConflict, true)
    assert(text().includes('建议正文'))
    assert(q('#review').hidden)
  })
  await t.test('新建先选模式，可返回或取消。创建失败后可改选，成功清除权限提示', async t => {
    const fetchState = globalThis.fetch
    let attempts = 0
    t.mock.method(globalThis,'fetch',async (route,options) => {
      if (route !== './session') return fetchState(route,options)
      const body=JSON.parse(options.body)
      assert.equal(body.action,'new')
      assert.equal(body.kind,attempts===0 ? 'readonly' : 'ordinary')
      assert.equal(body.currentId,doc.session.currentId)
      if (++attempts === 1) return Response.json({error:'无法确认只读权限。'},{status:503})
      return Response.json(doc)
    })
    await click('#connection')
    await click('#newThread')
    assert.equal(attempts,0)
    const pick = kind=>'#newThreadPicker [data-kind="'+kind+'"]'
    assert.equal(document.activeElement,q(pick('readonly')))
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    assert.equal(document.activeElement,q('#newThread'))
    assert(q('#newThreadPicker').hidden)
    await click('#newThread')
    await click('#newThreadBack')
    assert.equal(attempts,0)
    await click('#newThread')
    await click(pick('readonly'))
    assert(!q('#notice').hidden)
    assert.match(q('#notice').textContent,/无法确认只读权限/)
    await click('#connection')
    await click('#newThread')
    await click(pick('ordinary'))
    assert.equal(attempts,2)
    assert(q('#notice').hidden)
  })
  await t.test('无法确定目标的建议禁止覆盖原文', async () => {
    doc.suggestions = [edit('已不存在的文字', '修订')]
    await poll()
    await click('#pending')
    assert(q('#accept').disabled)
    document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))
    assert(q('#review').hidden)
    assert.equal(document.activeElement,view.contentDOM)
    assert.equal(q('#pendingCount').textContent,'1')
  })
  await t.test('方向键切换创作和素材页签，保留正文、光标和待审建议', async () => {
    assert.equal(q('#folderName').textContent,'旅行手记')
    assert.equal(q('#filename').textContent,'草稿.md')
    const original = text()
    view.dispatch({selection:{anchor:4}})
    const move = async key => {
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
      await wait(0)
    }
    q('#writeTab').focus()
    await move('ArrowRight')
    assert.equal(document.activeElement,q('#assetsTab'))
    assert.equal(q('#assetsTab').getAttribute('aria-selected'),'true')
    assert.equal(q('#writeTab').tabIndex,-1)
    assert(q('#writingPane').hidden && q('footer').hidden && !q('#materials').hidden)
    assert.equal(q('.mat-name').textContent,'旅行 记录.txt')
    await move('ArrowLeft')
    assert.equal(document.activeElement,q('#writeTab'))
    assert.equal(q('#writeTab').getAttribute('aria-selected'),'true')
    assert.equal(q('#assetsTab').tabIndex,-1)
    assert(!q('#writingPane').hidden && !q('footer').hidden && q('#materials').hidden)
    assert.equal(text(),original)
    assert.equal(view.state.selection.main.head,4)
    assert.equal(q('#pendingCount').textContent,'1')
  })
  await t.test('顶栏直接显示工程路径，同名任务换目录后也刷新，工程根目录不重复',async()=>{
    const before=requests.length
    for (const parent of ['02_forma_artifacts/草稿箱','01_forma/资料','本机草稿箱',undefined]) {
      doc.folderParent=parent
      await poll()
      const path=parent ? parent+'/'+doc.folder : doc.folder
      assert.equal(q('#folderName').textContent,path)
      assert.equal(q('#chooseFolder').title,'切换任务文件夹 · '+path)
      assert.equal(q('#chooseFolder').getAttribute('aria-label'),'切换任务文件夹，当前为'+path)
      assert.equal(q('#folderName .folder-parent')?.textContent,parent)
      assert(q('#foldersPanel').hidden)
    }
    assert(!requests.slice(before).some(r=>r.route==='./folders'))
  })
  await t.test('任务文件夹只从顶栏选择，文档菜单直接列出文件并保留新建入口', async () => {
    assert.equal(q('header #folderName').textContent,doc.folder)
    assert.equal(q('#renameFolder, #renameDocument, .rename-trigger'),null)
    await click('#chooseFolder')
    assert.equal(requests.at(-1).route,'./folders')
    const current=q('#folderList [aria-current]')
    assert.equal(current.textContent,'01_forma/草稿箱/'+doc.folder)
    assert.equal(current.title,current.textContent)
    assert.equal(current.getAttribute('aria-label'),current.title)
    assert.equal(current.querySelector('.file-name').textContent,doc.folder)
    await click('#folderList [aria-current]')
    assert(q('#foldersPanel').hidden)
    assert.equal(requests.at(-1).route,'./folders')
    await click('#chooseFolder')
    await click('#pickFolder')
    assert.equal(requests.at(-1).route,'./choose')
    assert(q('#foldersPanel').hidden)
    await click('#filesButton')
    assert.equal(q('#filesPanel > :not([hidden])'),q('#fileList'))
    assert(!q('#filesPanel').textContent.includes(doc.folder))
    assert.doesNotMatch(q('#filesPanel').textContent,/选择文件夹/)
    assert.equal(q('#fileList [aria-current] .file-name').textContent,doc.name)
    await click('#newFile')
    assert.equal(document.activeElement,q('#newFileName'))
    await click('#cancelFile')
    await click('#filesButton')
    assert(q('#filesPanel').hidden)
  })
  await t.test('逐级浏览任务子目录，返回时恢复焦点，读取失败和迟到的响应不改变当前目录',async t=>{
    const {promise,resolve}=Promise.withResolvers()
    const directories=[{name:'资料',key:'notes'},{name:'已移动',key:'missing'},{name:'慢目录',key:'slow'}]
    const root={bound:true,directories,documents:[{name:doc.name,current:true}]}
    service.setPicker((route,{directoryKey})=>{
      if (route==='./create') return Response.json(doc)
      if (directoryKey==='slow') return promise
      if (directoryKey==='missing') return Response.json({error:'目录已移动。'},{status:409})
      if (directoryKey==='notes') return Response.json({bound:true,directory:'资料',directoryKey:'notes',
        parentKey:'root',directories:[{name:'附录',key:'extra'}],documents:[]})
      if (directoryKey==='extra') return Response.json({bound:true,directory:'资料/附录',directoryKey:'extra',
        parentKey:'notes',documents:[]})
      return Response.json(root)
    })
    t.after(()=>service.setPicker())
    const key=key=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
    await click('#filesButton')
    assert.equal(q('#fileList').firstElementChild.title,'资料')
    await click('#fileList [title="资料"]')
    assert.equal(requests.at(-1).directoryKey,'notes')
    assert.equal(document.activeElement.title,'附录')
    key('ArrowRight')
    await wait(0)
    assert.equal(q('#documentDirectory').textContent,'资料/附录')
    assert.match(q('#fileTip').textContent,/暂无文档/)
    assert.equal(document.activeElement,q('#newFile'))
    await click('#newFile')
    q('#newFileName').value='旅程'
    await click('#newFileForm [type=submit]')
    assert.deepEqual(requests.at(-1),{route:'./create',documentId:doc.id,name:'旅程',directoryKey:'extra'})
    await click('#filesButton')
    await click('#fileList [title="资料"]')
    key('ArrowLeft')
    await wait(0)
    assert.equal(requests.at(-1).directoryKey,'root')
    assert.equal(document.activeElement.title,'资料')
    await click('#fileList [title="已移动"]')
    assert.match(q('#fileTip').textContent,/目录已移动/)
    assert.equal(q('#fileList [aria-current]').title,doc.name)
    await click('#fileList [title="慢目录"]')
    assert.equal(q('#fileList').getAttribute('aria-busy'),'true')
    await click('#filesButton')
    await click('#filesButton')
    resolve(Response.json({bound:true,directory:'慢目录',directoryKey:'slow',documents:[]}))
    await wait(0)
    assert(q('#upDirectory').hidden)
    assert.equal(q('#fileList [aria-current]').title,doc.name)
    await click('#filesButton')
  })
  await t.test('同名文件按所在目录切换、改名、移动和删除，重新打开定位到当前目录',async t=>{
    const child={...doc,id:'nested',directory:'资料'}
    const original={name:doc.name,documentId:doc.id}
    service.setPicker((route,{documentId,directoryKey})=>{
      const nested=documentId===child.id
      if (route==='./select') return Response.json(child)
      if (route==='./renamedocument') return Response.json(nested ? child : doc)
      const inside=directoryKey ? directoryKey==='notes' : nested
      return Response.json({bound:true,documents:[{name:doc.name,current:nested===inside}],
        ...inside ? {directory:'资料',directoryKey:'notes',parentKey:'root'} : {directories:[{name:'资料',key:'notes'}]}})
    })
    t.after(async()=>{ service.setPicker(); await poll() })
    const more='#fileList .item-action'
    async function rename() {
      await click(more)
      await click('#fileList .renamedocument')
      q('#renameInput').value='改名'
      await click('#renameConfirm')
      return requests.at(-1)
    }
    await click('#filesButton')
    await click('#fileList .directory-open')
    assert(!q('#fileList [aria-current]'))
    const action={route:'./renamedocument',name:'改名',previous:doc.name,version:doc.version,directoryKey:'notes'}
    assert.deepEqual(await rename(),{...action,documentId:doc.id,targetName:doc.name})
    await click('#filesButton')
    await click('#fileList .directory-open')
    await click('#fileList .item-open')
    assert.deepEqual(requests.at(-1),{route:'./select',...original,directoryKey:'notes'})
    assert.equal(q('#filename').textContent,'资料/'+doc.name)
    await click('#filesButton')
    assert.equal(q('#fileList [aria-current]').title,doc.name)
    assert.deepEqual(await rename(),{...action,documentId:child.id})
    for (const op of ['movedocument','trashdocument']) {
      await click('#filesButton')
      if (op==='trashdocument') await click('#upDirectory')
      await click(more)
      await click('#fileList .'+op)
      assert.deepEqual(requests.at(-1),{route:'./'+op,documentId:child.id,version:doc.version,name:doc.name,
        directoryKey:op==='trashdocument' ? 'root' : 'notes'})
    }
  })
  const menuLabels=list=>[...q(list+' .item-actions:not([hidden])').children].map(button=>button.textContent)
  await t.test('可单独移除最近记录或请求整夹移到废纸篓，不误触切换',async()=>{
    const more='#folderList .item-row:last-child .item-action'
    await click('#chooseFolder')
    assert(!q('#folderList .removetask'))
    await click(more)
    assert.deepEqual(menuLabels('#folderList'),['重命名…','移动到…','从最近打开移除','将文件夹移到废纸篓…'])
    assert.equal(document.activeElement.textContent,'重命名…')
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    assert.equal(document.activeElement,q(more))
    assert.equal(q(more).getAttribute('aria-expanded'),'false')
    await click(more)
    await click('#folderList .item-row:last-child .removerecent')
    assert.deepEqual(requests.at(-1),{route:'./removerecent',folderKey:'other',documentId:doc.id})
    assert.equal(q('#folderList').children.length,1)
    await click('#chooseFolder')
    await click('#chooseFolder')
    await click(more)
    await click('#folderList .item-row:last-child .trashfolder')
    assert.deepEqual(requests.at(-1),{route:'./trashfolder',folderKey:'other',version:doc.version,documentId:doc.id})
    assert.equal(q('#folderName').textContent,doc.folder)
  })

  await t.test('删除另一篇文档先保存，发送文件名后保持原稿和光标',async()=>{
    append('先保存再删除')
    const release=service.holdSave()
    await click('#filesButton')
    await click('#fileList .item-row:last-child .item-action')
    assert.deepEqual(menuLabels('#fileList'),['重命名…','移动到…','将文档移到废纸篓…'])
    assert.equal(requests.at(-1).route,'./documents')
    await click('#fileList .item-row:last-child .trashdocument')
    assert.equal(requests.at(-1).route,'./save')
    release()
    await wait(10)
    assert.deepEqual(requests.at(-1),{route:'./trashdocument',name:'正文.md',version:doc.version,documentId:doc.id})
    assert.equal(q('#filename').textContent,doc.name)
    assert.equal(text(),doc.text)
  })

  await t.test('最近任务返回时保留已移到「全部任务」的焦点',async t=>{
    t.after(()=>view.focus())
    q('#chooseFolder').focus()
    const opening=click('#chooseFolder')
    assert.equal(q('#folderList').children.length,0)
    q('#allTasks').focus()
    await opening
    assert.equal(q('#folderList').children.length,2)
    assert.equal(document.activeElement,q('#allTasks'))
  })

  await t.test('中文候选按键不切换任务、不取消搜索或改名，Esc 才逐层返回',async t=>{
    const before=requests.length
    const press=(key,options={})=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
      {key,bubbles:true,cancelable:true,...options}))
    t.after(()=>{ if (!q('#foldersPanel').hidden) q('#chooseFolder').click(); press('Escape') })
    await click('#chooseFolder')
    await click('#allTasks')
    const field=q('#taskSearch')
    field.value='产品'
    field.dispatchEvent(new Event('input'))
    for (const composing of [{isComposing:true},{keyCode:229}]) {
      press('Escape',composing)
      assert.equal(field.value,'产品')
      press('Enter',composing)
      assert(document.activeElement===field)
    }
    assert.equal(press('Escape'),false)
    assert.equal(field.value,'')
    assert.equal(press('Escape'),false)
    await wait(0)
    assert(document.activeElement===q('#allTasks'))
    await click('#folderList .item-action')
    await click('#folderList .renamefolder')
    press('Escape',{keyCode:229})
    assert(document.activeElement===q('#renameInput') && !q('#renameForm').hidden)
    assert.equal(press('Escape'),false)
    assert(document.activeElement===q('#chooseFolder'))
    assert.deepEqual(requests.slice(before).map(r=>r.route),['./folders','./tasks','./folders'])
  })

  await t.test('文档改名等待结果时移到页签，迟到错误保留提示和页签焦点',async t=>{
    const delayed=Promise.withResolvers()
    service.setPicker(route=>route==='./documents'
      ? Response.json({bound:true,documents:[{name:doc.name,current:true}]}) : delayed.promise)
    t.after(()=>{
      service.setPicker()
      if (!q('#notice').hidden) q('#notice button').click()
      if (!q('#renameForm').hidden) q('#renameCancel').click()
    })
    await click('#filesButton')
    await click('#fileList .item-action')
    await click('#fileList .renamedocument')
    q('#renameInput').value='新名字'
    await click('#renameConfirm')
    q('#writeTab').focus()
    delayed.resolve(Response.json({error:'文档已移动。'},{status:409}))
    await wait(0)
    assert(document.activeElement===q('#writeTab'))
    assert.match(q('#renameError').textContent,/已移动/)
  })

  await t.test('全部任务可查找更早的任务，清空搜索或返回最近打开都不影响文稿',async()=>{
    const before=text()
    await click('#chooseFolder')
    assert.equal(q('#folderHeading').textContent,'最近打开')
    await click('#allTasks')
    const field=q('#taskSearch'), list=q('#folderList')
    const key=key=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
    const search=value=>{ field.value=value; field.dispatchEvent(new Event('input',{bubbles:true})) }
    assert.equal(requests.at(-1).route,'./tasks')
    assert.equal(document.activeElement,field)
    assert.equal(list.children.length,7)
    assert(q('#folderList [aria-current=true]'))
    assert.equal(list.querySelectorAll('.item-action').length,7)
    assert(q('#folderList [aria-current=true] + .item-action'))
    assert.equal(list.querySelectorAll('.removerecent').length,2)
    assert.equal(list.querySelectorAll('.removetask').length,7)
    assert.equal(list.querySelectorAll('.trashfolder').length,7)
    const count=requests.length
    search('不存在的任务')
    assert.equal(list.children.length,0)
    assert.match(q('#folderTip').textContent,/没有匹配/)
    key('Enter')
    key('Escape')
    assert.equal(field.value,'')
    assert.equal(list.children.length,7)
    search('旧项目')
    assert.equal(list.children.length,1)
    assert(q('#folderList .item-action'))
    assert.equal(requests.length,count)
    key('ArrowDown')
    assert(document.activeElement.textContent.includes('API 方案'))
    key('Escape')
    await wait(0)
    assert.equal(document.activeElement,q('#allTasks'))
    assert.equal(q('#folderHeading').textContent,'最近打开')
    assert.equal(list.children.length,2)
    await click('#allTasks')
    assert.equal(field.value,'')
    search(' api ')
    assert.equal(list.children.length,1)
    assert.equal(q('#taskCount').textContent,'1 / 7')
    key('Enter')
    await wait(10)
    assert.deepEqual(requests.at(-1),{route:'./switchfolder',folderKey:'task:old',documentId:doc.id})
    assert(q('#foldersPanel').hidden)
    assert.equal(text(),before)
  })

  await t.test('从列表移除当前任务只更新搜索结果，文档和会话保持打开',async()=>{
    const start=requests.length, before=text(), link=q('#openThread').href
    await click('#chooseFolder')
    await click('#allTasks')
    const search=q('#taskSearch')
    search.value=doc.folder
    search.dispatchEvent(new Event('input',{bubbles:true}))
    await click('#folderList [aria-current=true] + .item-action')
    assert(!q('#folderList .removetask').hasAttribute('aria-haspopup'))
    await click('#folderList .removetask')
    assert.deepEqual(requests.at(-1),{route:'./removetask',folderKey:'task:current',documentId:doc.id})
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./folders','./tasks','./removetask'])
    assert.equal(document.activeElement,search)
    assert.equal(search.value,doc.folder)
    assert.equal(q('#taskCount').textContent,'0 / 6')
    assert.equal(q('#folderList').children.length,0)
    assert.match(q('#folderTip').textContent,/已从列表移除.*文件夹.*Codex 会话.*保留/)
    assert.equal(q('#folderName').textContent,doc.folder)
    assert.equal(q('#openThread').href,link)
    assert.equal(text(),before)
    await click('#chooseFolder')
  })

  await t.test('在全部任务移除最近记录后保留筛选和焦点，移到废纸篓仍需单独确认',async()=>{
    const start=requests.length, before=text()
    await click('#chooseFolder')
    await click('#allTasks')
    const search=q('#taskSearch')
    search.value='产品发布'
    search.dispatchEvent(new Event('input',{bubbles:true}))
    await click('#folderList .item-action')
    assert.deepEqual(menuLabels('#folderList'),['重命名…','移动到…','从最近打开移除','从列表移除','将文件夹移到废纸篓…'])
    await click('#folderList .removerecent')
    assert.deepEqual(requests.at(-1),{route:'./removerecent',folderKey:'other',fromTasks:true,documentId:doc.id})
    assert.equal(search.value,'产品发布')
    assert.equal(q('#folderHeading').textContent,'全部任务')
    assert.equal(q('#taskCount').textContent,'1 / 7')
    assert.equal(q('#folderList .file-name').textContent,'产品发布')
    assert.equal(document.activeElement,q('#folderList .item-action'))
    assert.match(q('#folderTip').textContent,/已从最近打开移除/)
    await click('#folderList .item-action')
    assert.deepEqual(menuLabels('#folderList'),['重命名…','移动到…','从列表移除','将文件夹移到废纸篓…'])
    await click('#folderList .trashfolder')
    assert.deepEqual(requests.at(-1),{route:'./trashfolder',folderKey:'task:产品发布',version:doc.version,documentId:doc.id})
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./folders','./tasks','./removerecent','./trashfolder'])
    assert(q('#foldersPanel').hidden)
    assert.equal(q('#folderName').textContent,doc.folder)
    assert.equal(text(),before)
  })

  await t.test('最近任务支持键盘选择和取消，切换前等当前稿件保存完成',async()=>{
    await click('#chooseFolder')
    assert.equal(q('#chooseFolder').getAttribute('aria-expanded'),'true')
    const key=key=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
    key('ArrowDown')
    assert.equal(document.activeElement.textContent,'产品发布')
    key('Escape')
    assert.equal(document.activeElement,q('#chooseFolder'))
    assert(q('#foldersPanel').hidden)
    append('切换任务前输入')
    const release=service.holdSave()
    await click('#chooseFolder')
    await click('#folderList button[title="产品发布"]')
    assert.equal(requests.at(-1).route,'./save')
    assert.equal(q('#foldersPanel').getAttribute('aria-busy'),'true')
    release()
    await wait(10)
    assert.deepEqual(requests.at(-1),{route:'./switchfolder',documentId:doc.id,folderKey:'other'})
    assert(q('#foldersPanel').hidden)
    assert.equal(q('#folderName').textContent,doc.folder)
    assert.equal(text(),doc.text)
  })
  await t.test('切换前等原文保存，同一任务共享素材，分别保留光标与建议', async () => {
    append('切换前的手写内容')
    view.dispatch({selection:{anchor:6}})
    await click('#filesButton')
    assert.equal(q('#fileList [aria-current] .file-pending').textContent,'1 待审')
    const release = service.holdSave()
    await click('#fileList button[title="正文.md"]')
    assert.equal(requests.at(-1).route,'./save')
    assert.equal(requests.at(-1).documentId,'A')
    assert.equal(q('#filename').textContent,'草稿.md')
    release()
    await wait(10)
    assert.equal(requests.at(-1).route,'./select')
    assert.equal(requests.at(-1).documentId,'A')
    assert(doc.text.endsWith('切换前的手写内容'))
    assert.equal(text(),doc.text)
    assert.equal(q('#filename').textContent,'正文.md')
    assert.equal(q('#folderName').textContent,'旅行手记')
    assert.equal(q('#openThread').href,doc.session.url)
    assert(q('#filesPanel').hidden && q('#review').hidden)
    assert.equal(view.state.selection.main.head,0)
    assert.equal(q('#pendingCount').textContent,'0')
    await click('#assetsTab')
    assert.equal(q('.mat-name').textContent,'旅行 记录.txt')
    assert.equal(q('.mat-used').textContent,'2 篇引用')
    await click('#writeTab')
    append('第二篇')
    await click('#save')
    assert.equal(requests.at(-1).documentId,'B')
  })
  await t.test('另一窗口切换文档时保留未保存的编辑，禁止覆盖新文件', async () => {
    const count = requests.length
    append('尚未保存')
    const draft = text()
    Object.assign(doc,{id:'C',name:'提纲.md',version:'another',text:'提纲'})
    await poll()
    assert(!q('#changed').hidden && q('#overwrite').hidden)
    assert.equal(q('#filename').textContent,'正文.md')
    assert.equal(text(),draft)
    shortcut()
    await wait(0)
    assert.equal(requests.length,count)
    assert.equal(doc.text,'提纲')
    await click('#reload')
    assert(q('#changed').hidden)
    assert.equal(q('#filename').textContent,'提纲.md')
    assert.equal(text(),'提纲')
  })
  await t.test('同一任务切换文档时保留素材搜索和预览，切换素材库后清空', async () => {
    await click('#assetsTab')
    const search=q('.mat-search input')
    search.value='记录'
    search.dispatchEvent(new Event('input'))
    await click('.mat-row')
    const preview=q('.mat-preview')
    assert.match(preview.textContent,/旅行记录的内容/)
    let copied
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied=text}}})
    await click('.mat-reference button')
    assert.equal(copied,'[旅行 记录.txt](assets/旅行%20记录.txt)')
    await click('#filesButton')
    await click('#fileList button[title="正文.md"]')
    assert.equal(search.value,'记录')
    assert.equal(q('.mat-preview'),preview)
    doc.directory='第二卷/正文'
    await poll()
    assert.equal(q('.mat-preview'),preview)
    assert.equal(q('.mat-reference code').textContent,'../../assets/旅行 记录.txt')
    await click('.mat-reference button')
    assert.equal(copied,'[旅行 记录.txt](../../assets/旅行%20记录.txt)')
    delete doc.directory
    doc.materialScope='new-folder'
    await poll()
    assert.equal(search.value,'')
    assert.equal(q('.mat-preview'),null)
    assert(!q('.mat-empty').hidden)
    await click('#writeTab')
  })
  const folderMore='#folderList [aria-current=true] + .item-action'
  const fileMore='#fileList [aria-current=true] + .item-action'
  await t.test('移动当前或其他文档时先保存，按所点行传文件名，不提前切换文档',async()=>{
    const before=doc.name, link=q('#openThread').href
    const start=requests.length
    append('移动前输入')
    const release=service.holdSave()
    await click('#filesButton')
    await click('#fileList .item-row:last-child .item-action')
    await click('#fileList .item-row:last-child .movedocument')
    assert.equal(requests.at(-1).route,'./save')
    release()
    await wait(10)
    const expected={route:'./movedocument',documentId:doc.id,version:doc.version}
    assert.deepEqual(requests.at(-1),{...expected,name:'旅行随笔.markdown'})
    assert(q('#filesPanel').hidden)
    await click('#filesButton')
    await click(fileMore)
    await click('#fileList .movedocument')
    assert.deepEqual(requests.at(-1),{...expected,name:before})
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./documents','./save','./movedocument','./documents','./movedocument'])
    assert(q('#filesPanel').hidden)
    assert.equal(q('#filename').textContent,before)
    assert.equal(q('#openThread').href,link)
    assert.equal(text(),doc.text)
  })
  await t.test('移动当前任务或搜索到的其他任务，传所选列表的键，不触发打开',async()=>{
    const start=requests.length, before=text()
    const expected={route:'./movefolder',documentId:doc.id,version:doc.version}
    await click('#chooseFolder')
    await click(folderMore)
    await click('#folderList .movefolder')
    assert.deepEqual(requests.at(-1),{...expected,folderKey:'current'})
    assert(q('#foldersPanel').hidden)
    await click('#chooseFolder')
    await click('#allTasks')
    const field=q('#taskSearch')
    field.value='旧项目'
    field.dispatchEvent(new Event('input',{bubbles:true}))
    await click('#folderList .item-action')
    assert.deepEqual(menuLabels('#folderList'),['重命名…','移动到…','从列表移除','将文件夹移到废纸篓…'])
    await click('#folderList .movefolder')
    assert.deepEqual(requests.at(-1),{...expected,folderKey:'task:old'})
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./folders','./movefolder','./folders','./tasks','./movefolder'])
    assert(q('#foldersPanel').hidden)
    assert.equal(q('#folderName').textContent,doc.folder)
    assert.equal(text(),before)
  })
  await t.test('非当前文档和任务的改名使用各自原名和后缀，保持当前选中项',async()=>{
    const start=requests.length, before=text(), folder=doc.folder, name=doc.name
    const otherFile='#fileList .item-row:last-child', otherFolder='#folderList .item-row:last-child'
    await click('#filesButton')
    await click(otherFile+' .item-action')
    await click(otherFile+' .renamedocument')
    assert.equal(q('#renameInput').value,'旅行随笔')
    assert.equal(q('#renameSuffix').textContent,'.markdown')
    q('#renameInput').value='沿途见闻'
    await click('#renameConfirm')
    assert.deepEqual(requests.at(-1),{route:'./renamedocument',documentId:doc.id,version:doc.version,
      previous:'旅行随笔.markdown',targetName:'旅行随笔.markdown',name:'沿途见闻'})
    assert(q('#renameForm').hidden)
    await click('#filesButton')
    assert.equal(q(otherFile+' .file-name').textContent,'沿途见闻.markdown')
    assert.equal(q('#fileList [aria-current] .file-name').textContent,name)
    await click('#filesButton')
    await click('#chooseFolder')
    await click(otherFolder+' .item-action')
    await click(otherFolder+' .renamefolder')
    assert.equal(q('#renameInput').value,'产品发布')
    q('#renameInput').value='发布计划'
    await click('#renameConfirm')
    assert.deepEqual(requests.at(-1),{route:'./renamefolder',documentId:doc.id,version:doc.version,
      previous:'产品发布',folderKey:'other',name:'发布计划'})
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./documents','./renamedocument','./documents','./folders','./renamefolder'])
    assert(q('#renameForm').hidden)
    assert.equal(q('#filename').textContent,name)
    assert.equal(q('#folderName').textContent,folder)
    assert.equal(text(),before)
  })
  await t.test('受限文件夹不显示改名和移动，其他任务与当前文档仍可操作',async()=>{
    doc.canRenameFolder=false
    await poll()
    await click('#chooseFolder')
    await click(folderMore)
    assert.deepEqual(menuLabels('#folderList'),['从最近打开移除'])
    assert(q('#folderList .removerecent'))
    await click('#allTasks')
    await click(folderMore)
    assert.deepEqual(menuLabels('#folderList'),['从最近打开移除','从列表移除'])
    await click('#folderList .item-row:last-child .item-action')
    assert.deepEqual(menuLabels('#folderList'),['重命名…','移动到…','从列表移除','将文件夹移到废纸篓…'])
    await click('#chooseFolder')
    await click('#filesButton')
    await click(fileMore)
    assert.equal(document.activeElement,q('#fileList .renamedocument'))
    assert.deepEqual(menuLabels('#fileList'),['重命名…','移动到…','将文档移到废纸篓…'])
    await click('#filesButton')
    delete doc.canRenameFolder
    await poll()
  })
  await t.test('当前项的更多操作支持方向键，Esc 逐层返回，取消改名后焦点回到文档名',async()=>{
    const key=key=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}))
    const start=requests.length
    await click('#chooseFolder')
    await click(folderMore)
    assert.equal(document.activeElement,q('#folderList .renamefolder'))
    key('ArrowDown')
    assert.equal(document.activeElement,q('#folderList .movefolder'))
    key('ArrowDown')
    assert.equal(document.activeElement,q('#folderList .removerecent'))
    key('Escape')
    assert.equal(document.activeElement,q(folderMore))
    assert(!q('#foldersPanel').hidden)
    key('Escape')
    assert.equal(document.activeElement,q('#chooseFolder'))
    await click('#filesButton')
    await click(fileMore)
    assert.equal(q(fileMore).getAttribute('aria-expanded'),'true')
    assert.equal(document.activeElement,q('#fileList .renamedocument'))
    key('ArrowDown')
    assert.equal(document.activeElement,q('#fileList .movedocument'))
    key('ArrowDown')
    assert.equal(document.activeElement,q('#fileList .trashdocument'))
    key('ArrowUp')
    assert.equal(document.activeElement,q('#fileList .movedocument'))
    key('ArrowUp')
    assert.equal(document.activeElement,q('#fileList .renamedocument'))
    key('Escape')
    assert.equal(document.activeElement,q(fileMore))
    assert.equal(q(fileMore).getAttribute('aria-expanded'),'false')
    assert(!q('#filesPanel').hidden)
    await click(fileMore)
    await click('#fileList .renamedocument')
    assert(q('#filesPanel').hidden && !q('#renameForm').hidden)
    await click('#renameCancel')
    assert(q('#renameForm').hidden)
    assert.equal(document.activeElement,q('#filesButton'))
    assert.deepEqual(requests.slice(start).map(r=>r.route),['./folders','./documents'])
  })
  await t.test('全部任务中可给当前文件夹改名，Esc 取消后回到文件夹名',async()=>{
    await click('#chooseFolder')
    await click('#allTasks')
    const count=requests.length
    await click(folderMore)
    assert.equal(document.activeElement,q('#folderList .renamefolder'))
    await click('#folderList .renamefolder')
    assert(q('#foldersPanel').hidden && !q('#renameForm').hidden)
    const field=q('#renameInput')
    assert.equal(document.activeElement,field)
    assert.equal(field.value,doc.folder)
    field.value='临时名称'
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    assert(q('#renameForm').hidden)
    assert.equal(document.activeElement,q('#chooseFolder'))
    assert.equal(requests.length,count)
  })
  await t.test('文档改名时空名称不提交，已有文件名可就地更正', async () => {
    await click('#filesButton')
    const count=requests.length
    await click(fileMore)
    await click('#fileList .renamedocument')
    const field=q('#renameInput')
    assert.equal(document.activeElement,field)
    assert.equal(field.value,'正文')
    assert.equal(q('#renameSuffix').textContent,'.md')
    field.value='  '
    await click('#renameConfirm')
    assert.equal(field.getAttribute('aria-invalid'),'true')
    assert.equal(requests.length,count)
    field.value='已有'
    await click('#renameConfirm')
    assert.match(q('#renameError').textContent,/名称已被使用/)
    assert.equal(q('#filename').textContent,'正文.md')
    assert.equal(document.activeElement,field)
    field.value='采访纪要.md'
    field.dispatchEvent(new Event('input'))
    assert.equal(q('#renameSuffix').textContent,'')
    await click('#renameConfirm')
    assert(q('#renameForm').hidden)
    assert.equal(q('#filename').textContent,'采访纪要.md')
    assert.equal(q('#folderName').textContent,'旅行手记')
  })
  await t.test('先保存手写内容再改文件夹名，保留当前正文、光标和会话',async () => {
    doc.folderParent='01_forma/草稿箱'
    await poll()
    append('手写内容')
    view.dispatch({selection:{anchor:2}})
    const before=text(),link=q('#openThread').href
    await click('#chooseFolder')
    await click(folderMore)
    await click('#folderList .renamefolder')
    assert.equal(q('#renameInput').value,'旅行手记')
    q('#renameInput').value='出行计划'
    const release=service.holdSave()
    await click('#renameConfirm')
    assert.equal(requests.at(-1).route,'./save')
    assert(q('#renameConfirm').disabled)
    release()
    await wait(10)
    assert.equal(requests.at(-1).route,'./renamefolder')
    assert.equal(q('#folderName').textContent,'01_forma/草稿箱/出行计划')
    delete doc.folderParent
    assert.equal(q('#filename').textContent,'采访纪要.md')
    assert.equal(doc.text,before)
    assert.equal(text(),before)
    assert.equal(view.state.selection.main.head,2)
    assert.equal(q('#openThread').href,link)
    assert.match(document.title,/采访纪要.md.*出行计划/)
  })

  // jsdom's Location.reload is read-only. Observe navigation without
  // destroying the editor while testing both aborted and successful saves.
  const originalLocation=globalThis.location
  const reload=t.mock.fn()
  globalThis.location={get search(){return originalLocation.search},reload}
  t.after(()=>{ globalThis.location=originalLocation })

  await t.test('同一版本不提示，发现新版后保留编辑焦点并等待点击',async () => {
    const banner=q('#updateAvailable')
    assert(banner.hidden)
    await poll()
    assert(banner.hidden)
    const before=text(), count=requests.length
    view.focus()
    view.dispatch({selection:{anchor:3}})
    doc.buildId='2'.repeat(32)
    await poll()
    await poll()
    assert(!banner.closest('[hidden]'))
    assert.equal(q('#refreshApp').textContent.trim(),'点击刷新')
    assert.equal(document.activeElement,view.contentDOM)
    assert.equal(view.state.selection.main.head,3)
    assert.equal(text(),before)
    assert.equal(requests.length,count)
    assert.equal(reload.mock.callCount(),0)
  })

  await t.test('点击刷新时若保存失败，保留原稿和编辑内容，重试保存不会触发刷新',async t=>{
    const fetchState=globalThis.fetch
    let fail=true
    t.mock.method(globalThis,'fetch',async (route,options)=>{
      if (route==='./save' && fail) return Response.json({error:'写入失败'},{status:503})
      return fetchState(route,options)
    })
    const before=doc.text
    append('待保存的片段')
    await click('#refreshApp')
    assert.equal(reload.mock.callCount(),0)
    assert.equal(doc.text,before)
    assert.equal(text(),before+'待保存的片段')
    assert(!q('#failure').hidden)
    fail=false
    await click('#retry')
    assert.equal(doc.text,text())
    assert.equal(reload.mock.callCount(),0)
  })

  await t.test('点击刷新时遇到外部冲突，不覆盖磁盘或丢弃输入',async ()=>{
    append('本地输入')
    const draft=text()
    service.external()
    const disk=doc.text
    await click('#refreshApp')
    assert(!q('#changed').hidden)
    q('#refreshApp').click()
    await wait(0)
    assert.equal(reload.mock.callCount(),0)
    assert.equal(doc.text,disk)
    assert.equal(text(),draft)
    await click('#reload')
    assert.equal(text(),disk)
    assert.equal(reload.mock.callCount(),0)
  })

  await t.test('点击刷新等待最新内容保存，连续点击只刷新一次',async ()=>{
    const count=requests.length
    const release=service.holdSave()
    append('刷新前最后一次输入')
    const draft=text()
    await click('#refreshApp')
    assert.equal(requests.at(-1).route,'./save')
    assert.equal(requests.at(-1).text,draft)
    q('#refreshApp').click()
    assert.equal(reload.mock.callCount(),0)
    release()
    await wait(10)
    assert.equal(doc.text,draft)
    assert.equal(requests.length,count+1)
    assert.equal(reload.mock.callCount(),1)
  })

  await t.test('关闭本次提示后不重复打扰，遇到下一版再提示，回到原版时隐藏',async ()=>{
    await click('#dismissUpdate')
    await poll()
    assert(q('#updateAvailable').hidden)
    doc.buildId='3'.repeat(32)
    await poll()
    assert(!q('#updateAvailable').hidden)
    doc.buildId=pageBuild
    await poll()
    assert(q('#updateAvailable').hidden)
    assert.equal(reload.mock.callCount(),1)
  })
  await t.test('浏览其他任务先更新列表，选稿才更新正文，保留当前会话',async t=>{
    const original=text()
    const before=requests.length
    service.setPicker((route,body)=>{
      assert.equal(body.listingId,'new-list')
      if (route==='./documents') return Response.json({bound:true,documents:[{name:'计划.md'}]})
      assert.equal(route,'./select')
      Object.assign(doc,{id:'draft',materialScope:'launch',name:'计划.md',text:'产品计划',suggestions:[]})
      return Response.json(doc)
    })
    t.after(()=>service.setPicker())
    const chat=q('#openThread').href
    service.browseFolder()
    await click('#chooseFolder')
    await click('#folderList button[title="产品发布"]')
    assert.equal(q('#folderName').textContent,'产品发布')
    assert.equal(text(),original)
    assert(!q('#filesPanel').hidden)
    await click('#fileList .item-open')
    assert.deepEqual(requests.slice(before).map(r=>r.route),['./folders','./switchfolder','./documents','./select'])
    assert.equal(q('#filename').textContent,'计划.md')
    assert.equal(text(),'产品计划')
    assert.equal(q('#openThread').href,chat)
    await click('#connection')
    assert(!q('#returnFolder').hidden && q('#newThread').hidden)
    doc.session.selectedRoot=true
    await poll()
    assert(q('#returnFolder').hidden && q('#linkFolder').hidden)
    assert.match(q('#sessionDesc').textContent,/保存到原处/)
    assert(!q('#currentSession .session-more').hidden)
    assert(q('#currentSession .unbind-thread').hidden)
    delete doc.session.selectedRoot
    await click('#connection')
    delete doc.listingId
    delete doc.session.browsing
    delete doc.session.sessionFolder
    await poll()
  })
  await t.test('首行图片建议只在接受后预览，焦点回到正文时不会误展开源码',async()=>{
    const proposal='![图](docs/diagram.svg)'
    doc.suggestions=[edit(doc.text,proposal)]
    await poll()
    await click('#pending')
    assert.equal(q('#proposed').textContent,proposal)
    assert.equal(q('.md-image'),null)
    doc.images=[['docs/diagram.svg','accepted']]
    await click('#accept')
    assert.equal(text(),proposal)
    assert.equal(q('.md-image img').getAttribute('src'),'./image?id=accepted')
    delete doc.images
  })
  await t.test('从会话指定文档时离开素材页，普通轮询不切换页签',async()=>{
    await click('#assetsTab')
    await poll()
    assert(!q('#materials').hidden)
    Object.assign(doc,{showDocument:true,id:'named',name:'B.md',text:'指定打开 B'})
    await poll()
    delete doc.showDocument
    assert(q('#materials').hidden && !q('#writingPane').hidden)
    assert.equal(text(),'指定打开 B')
    const displayed=()=>fetch.mock.calls.findLast(c=>c.arguments[0]==='./state?visible=1').arguments[1].headers['X-Forma-Document']
    assert.equal(displayed(),undefined)
    const dialog=q('#taskReview')
    dialog.open=true
    await poll()
    assert.equal(displayed(),undefined)
    assert(dialog.open)
    dialog.open=false
    await poll()
    assert.equal(displayed(),'named')
  })
  await t.test('首次空页可以选择文件夹，取消命名不新建，确认只提交一次',async t=>{
    Object.assign(doc,{empty:true,id:'start',folder:'选择文件夹',folderBound:false,canCreateDraft:true,
      materialScope:'start',name:'选择文档',text:'',suggestions:[]})
    const count=()=>requests.filter(r=>r.route==='./create').length
    const before=count()
    service.setPicker((route,body)=>{
      if (route==='./documents') return Response.json({bound:false,canCreateDraft:true,documents:[]})
      assert.equal(route,'./create')
      assert.equal(body.documentId,'start')
      assert.equal(body.name,'旅行')
      Object.assign(doc,{id:'first',empty:false,folderBound:true,folder:'旅行',name:'旅行.md',materialScope:'first'})
      delete doc.canCreateDraft
      return Response.json(doc)
    })
    t.after(()=>service.setPicker())
    await poll()
    assert(!q('#noDocument').hidden && !q('#startDocument').hidden && !q('#startFolder').hidden)
    assert(q('#assetsTab').disabled)
    await click('#startDocument')
    assert.equal(document.activeElement,q('#newFileName'))
    await click('#cancelFile')
    assert.equal(count(),before)
    await click('#newFile')
    q('#newFileName').value='旅行'
    q('#newFileForm [type=submit]').click()
    q('#newFileForm [type=submit]').click()
    await wait(0)
    assert.equal(count(),before+1)
    assert.equal(q('#filename').textContent,'旅行.md')
    assert(q('#noDocument').hidden && !q('#writingPane').hidden)
  })
  await t.test('最后一篇移走后可以新建文档，整夹移走后可以重新选择任务',async()=>{
    Object.assign(doc,{empty:true,id:'empty',name:'选择文档',text:'',suggestions:[]})
    await poll()
    assert(q('#writingPane').hidden)
    assert(q('footer').hidden)
    assert(!q('#noDocument').hidden)
    assert.equal(text(),'')
    await click('#startDocument')
    assert.equal(document.activeElement,q('#newFileName'))
    await click('#cancelFile')
    Object.assign(doc,{id:'closed',folder:'选择文件夹',folderBound:false,materialScope:'closed'})
    await poll()
    assert(q('#filesButton').disabled)
    assert(q('#assetsTab').disabled)
    assert(q('#startDocument').hidden)
    q('#writeTab').focus()
    q('#writeTab').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))
    assert(q('#materials').hidden && !q('#noDocument').hidden)
    await click('#startFolder')
    assert.equal(requests.at(-1).route,'./choose')
  })
  await t.test('解绑或改绑后原页面不再显示过期权限，保留输入并停止写入',async()=>{
    const id='01234567-89ab-cdef-0123-456789abcdef'
    Object.assign(doc,{empty:false,id:'old-sidebar',folder:'项目',folderBound:true,name:'说明.md',
      session:{status:'connected',currentId:id,pageId:id,kind:'readonly',history:[]}})
    await poll()
    assert.equal(q('#connectionText').textContent,'只读保护')
    append('未保存内容')
    await click('#connection')
    await click('#currentSession .session-more')
    const count=requests.length
    doc.expired=true
    await poll()
    assert.equal(q('#connectionText').textContent,'页面已失效')
    assert(q('#connection').disabled)
    assert(q('#sessionPanel').hidden)
    assert(q('#currentSession').hidden)
    assert(!q('#openThread').hasAttribute('href'))
    assert.match(q('#failure').textContent,/复制未保存的内容/)
    shortcut()
    await wait(0)
    assert.equal(requests.length,count)
    assert.equal(text(),'未保存内容')
  })
})

test('保存等待中改选审阅入口或返回编辑，只执行最后的选择',async t=>{
  const window=workbenchWindow()
  const {doc,requests,edit,holdSave}=mockService(t)
  doc.suggestions=[edit('一级标题','新版')]
  doc.review={scope:'task',documents:[{id:'A',name:doc.name,items:doc.suggestions}],unavailable:[]}
  t.mock.method(globalThis,'setInterval',()=>0)
  const q=s=>document.querySelector(s)
  await import('../../web/app.js?reviewFocus')
  await wait(0)
  const {EditorView}=await import('../../web/vendor.js')
  const view=EditorView.findFromDOM(q('.cm-content'))
  t.after(()=>{view.destroy();window.close()})
  const dialog=q('#taskReview')
  dialog.showModal=()=>{dialog.open=true}
  const choose=selector=>{ q(selector).focus(); return q(selector).onclick() }
  const append=()=>view.dispatch({changes:{from:view.state.doc.length,insert:'接着写'}})
  append()
  const release=holdSave()
  const first=choose('#taskPending')
  const last=choose('#pending')
  release()
  await Promise.all([first,last])
  assert(!dialog.open && !q('#review').hidden && document.activeElement===q('#comparison'))
  assert(!requests.some(r=>r.route==='./taskreview'))
  q('#done').click()
  append()
  const finish=holdSave()
  const pending=choose('#pending')
  view.focus()
  finish()
  await pending
  assert(q('#review').hidden && view.hasFocus)
  assert.equal(doc.text,initial+'接着写接着写')
})

test('本篇审阅轮询替换或清空建议，不打断评论或文件菜单，Esc 每次只退一层',async t=>{
  const window=workbenchWindow()
  const {doc,edit}=mockService(t)
  doc.suggestions=[edit('一级标题','新版')]
  t.mock.method(globalThis,'setInterval',()=>0)
  const q=s=>document.querySelector(s)
  await import('../../web/app.js?pollFocus')
  if (!q('#imageViewer')) await import('../../web/zoom.js?pollFocus')
  await wait(0)
  const {EditorView}=await import('../../web/vendor.js')
  const view=EditorView.findFromDOM(q('.cm-content'))
  t.after(()=>{view.destroy();window.close()})
  const escape=()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
    {key:'Escape',bubbles:true,cancelable:true}))
  const poll=async()=>{ document.dispatchEvent(new Event('visibilitychange')); await wait(0) }
  await q('#pending').onclick()
  q('#commentsToggle').click()
  q('#save').focus()
  assert(q('#commentsPanel').hidden)
  q('#commentsToggle').click()
  doc.suggestions=[edit('次级标题','第二版')]
  await poll()
  assert(!q('#commentsPanel').hidden && document.activeElement===q('#commentsClose'))
  assert.equal(q('#proposed').textContent,'第二版')
  assert.equal(escape(),false)
  assert(q('#commentsPanel').hidden && !q('#review').hidden && document.activeElement===q('#commentsToggle'))
  assert.equal(escape(),false)
  assert(q('#review').hidden && view.hasFocus)
  await q('#pending').onclick()
  q('#filesButton').click()
  await wait(0)
  const file=document.activeElement
  assert(file.matches('#fileList button'))
  doc.suggestions=[]
  await poll()
  assert(q('#review').hidden && !q('#filesPanel').hidden && document.activeElement===file)
})

function checkWorkbenchMode(view, doc, mode) {
  const read = mode==='read'
  assert.equal(document.querySelector('#editor').dataset.mode,mode)
  assert.deepEqual([...document.querySelectorAll('#modes [aria-pressed=true]')].map(b=>b.dataset.mode),[mode])
  assert.equal(view.state.readOnly,read)
  assert.equal(view.contentDOM.getAttribute('aria-readonly'),String(read))
  assert.equal(view.scrollDOM.tabIndex,read ? 0 : -1)
  assert.equal(view.scrollDOM.getAttribute('aria-label'),read ? '阅读文档' : null)
  assert.equal(view.state.doc.toString(),doc.text)
}

for (const [surface,label] of [['browser','独立浏览器'],['','Codex 侧边栏'],['files','所有文件']]) {
  test(label+'发送评论只请求一次，仅可见且就绪的专属侧栏回复探测',async t=>{
    const window=workbenchWindow(surface ? '?surface='+surface : '')
    const {doc,requests}=mockService(t)
    t.mock.method(globalThis,'setInterval',()=>0)
    const q=s=>document.querySelector(s)
    const poll=async()=>{ document.dispatchEvent(new Event('visibilitychange')); await wait(0) }
    const pending=Promise.withResolvers()
    const item={id:'a',from:2,to:6,source:'一级标题',text:'一级标题',note:'换个标题'}
    doc.comments={revision:1,items:[item]}
    doc.commentProbe='first'
    doc.comment=async route=>{
      if (route==='./commentready') return {ok:true}
      await pending.promise
      return doc.comments={revision:2,items:[]}
    }
    if (surface==='files') {
      doc.local=true
      doc.session={status:'connected',bound:true,history:[]}
    } else {
      Object.assign(doc.session,{currentId:'main',pageId:'main',status:surface ? 'connected' : 'connecting'})
    }
    const {EditorView}=await import('../../web/vendor.js')
    await import('../../web/app.js?commentSurface='+surface)
    await wait(0)
    const view=EditorView.findFromDOM(q('.cm-content'))
    t.after(()=>{view.destroy();window.close()})
    q('#commentsToggle').click()
    const send=q('#commentMain')
    assert.deepEqual(requests,[])
    if (surface==='files') {
      assert(send.disabled)
      send.click()
      doc.session.commentToken='opaque'
    } else if (!surface) {
      doc.session.status='connected'
      doc.session.pageId='other'
      await poll()
      assert(send.disabled)
      assert.deepEqual(requests,[])
      doc.session.pageId=doc.session.currentId
      const delayed=Promise.withResolvers()
      doc.waitForState=delayed.promise
      await poll()
      Object.defineProperty(document,'hidden',{configurable:true,value:true})
      delayed.resolve()
      await wait(0)
      delete document.hidden
      delete doc.waitForState
      assert.deepEqual(requests,[])
    }
    doc.commentProbe='second'
    await poll()
    assert.deepEqual(requests,surface ? [] :
      [{route:'./commentready',documentId:doc.id,currentId:'main',probe:'second'}])
    delete doc.commentProbe
    assert(!send.hidden && !send.disabled)
    // macOS WebKit focuses the nearest focusable ancestor on mouse down.
    // Focusing #workbench instead would dismiss the panel before click.
    const ancestor=send.closest('[tabindex]')
    assert.equal(ancestor,q('#commentsPanel'))
    assert.equal(ancestor.tabIndex,-1)
    ancestor.focus()
    assert(!q('#commentsPanel').hidden)
    send.click()
    await wait(0)
    assert(send.disabled && q('#commentSide').disabled)
    if (surface) assert.match(q('#commentMessage').textContent,/侧栏就绪后自动发送/)
    assert.equal(requests.at(-1).route,'./commentsend')
    assert.equal(q('#commentList textarea').value,item.note)
    send.click()
    await poll()
    assert.equal(q('#commentCount').textContent,'1')
    pending.resolve()
    await wait(0)
    const sent=requests.filter(r=>r.route==='./commentsend')
    assert.equal(sent.length,1)
    assert.equal(sent[0].currentId,surface==='files'?'opaque':'main')
    assert.equal(sent[0].waitForSidebar,surface ? true : undefined)
    assert.equal(sent[0].target,'main')
    assert(!('createSide' in sent[0]) && !('sideId' in sent[0]))
    assert.equal(sent[0].documentId,doc.id)
    assert.equal(sent[0].revision,1)
    assert.equal(q('#commentCount').textContent,'0')
    assert.equal(view.state.doc.toString(),initial)
  })

  test(label+'一键发送到侧聊，首次请求创建，已有一个时直接复用',async t=>{
    const window=workbenchWindow(surface ? '?surface='+surface : '')
    const {doc,requests}=mockService(t)
    t.mock.method(globalThis,'setInterval',()=>0)
    const q=s=>document.querySelector(s)
    const item={id:'a',from:2,to:6,source:'一级标题',text:'一级标题',note:'换个标题'}
    const currentId=surface==='files' ? 'opaque' : 'main'
    if (surface==='files') {
      doc.local=true
      doc.session={status:'connected',bound:true,commentToken:currentId,history:[]}
    } else Object.assign(doc.session,{currentId,pageId:currentId})
    const {EditorView}=await import('../../web/vendor.js')
    await import('../../web/app.js?sideComment='+surface)
    await wait(0)
    const view=EditorView.findFromDOM(q('.cm-content'))
    t.after(()=>{view.destroy();window.close()})
    for (const sides of [[],[{id:'existing',title:'讨论'}]]) {
      const pending=Promise.withResolvers()
      const revision=sides.length ? 3 : 1
      doc.comments={revision,items:[item]}
      doc.comment=async route=>{
        if (route==='./commenttargets') return {sides}
        await pending.promise
        return doc.comments={revision:revision+1,items:[]}
      }
      document.dispatchEvent(new Event('visibilitychange'))
      await wait(0)
      const at=requests.length
      q('#commentsToggle').click()
      const side=q('#commentSide')
      side.focus()
      side.click()
      await wait(0)
      assert(side.disabled && q('#commentMain').disabled)
      assert.equal(document.activeElement,q('#commentMessage'))
      assert.equal(q('#commentMessage').textContent,'正在打开侧聊，就绪后自动发送…')
      assert.equal(q('#commentList textarea').value,item.note)
      side.click()
      q('#commentMain').click()
      pending.resolve()
      await wait(0)
      assert.deepEqual(requests.slice(at),[
        {route:'./commenttargets',documentId:doc.id,currentId,revision},
        {route:'./commentsend',documentId:doc.id,currentId,revision,target:'side',
          ...(sides.length ? {sideId:'existing'} : {createSide:true}),...(surface && {waitForSidebar:true})}
      ])
      assert.equal(q('#commentCount').textContent,'0')
      assert.match(q('#notice span').textContent,/已提交到侧聊.*转交主聊/)
      assert.equal(view.state.doc.toString(),initial)
    }
  })

  test(surface === 'files' ? '所有文件默认阅读，切换模式后保留选择与正文' : label+'默认编辑，不读写所有文件的模式和位置', async t => {
    const window = workbenchWindow(surface ? '?surface='+surface : '')
    const postMessage = t.mock.fn(async ()=>'source')
    if (surface!=='files') window.webkit = {messageHandlers:{formaFileMode:{postMessage},formaFilePosition:{postMessage}}}
    const {doc,requests} = mockService(t)
    t.mock.method(globalThis,'setInterval',()=>0)
    const {EditorView} = await import('../../web/vendor.js')
    await import('../../web/app.js?surface='+surface)
    await wait(0)
    const q = selector => document.querySelector(selector)
    const view = EditorView.findFromDOM(q('.cm-content'))
    t.after(()=>{ view?.destroy(); window.close() })
    if (surface!=='files') {
      checkWorkbenchMode(view,doc,'edit')
      view.dispatch({selection:{anchor:5}})
      view.scrollDOM.dispatchEvent(new Event('scroll'))
      q('#modes [data-mode=read]').click()
      window.dispatchEvent(new Event('pagehide'))
      await wait(0)
      checkWorkbenchMode(view,doc,'read')
      assert.equal(postMessage.mock.callCount(),0)
      return
    }
    checkWorkbenchMode(view,doc,'read')
    assert.notEqual(document.activeElement,view.scrollDOM)
    for (const mode of ['edit','source','read']) {
      q('#modes [data-mode='+mode+']').click()
      window.dispatchEvent(new Event('focus'))
      await wait(0)
      checkWorkbenchMode(view,doc,mode)
    }
    assert.equal(await window.formaSaveFile(),'')
    assert.equal(requests.length,0)
  })
}

test('所有文件按文档恢复上次的模式，偏好无效或不可用时先阅读', async t => {
  const {doc,requests} = mockService(t)
  t.mock.method(globalThis,'setInterval',()=>0)
  const modes = new Map([['invalid','unknown']])
  let page = 0
  // Each native selection creates a fresh page with a bridge scoped to that file.
  async function open(id, expected, next) {
    doc.id = id
    const window = workbenchWindow('?surface=files')
    const postMessage = t.mock.fn(async mode => {
      if (id==='unavailable') throw Error('偏好不可用')
      if (mode===null) return modes.get(id)
      modes.set(id,mode)
    })
    window.webkit = {messageHandlers:{formaFileMode:{postMessage}}}
    const {EditorView} = await import('../../web/vendor.js')
    await import('../../web/app.js?filePage='+(++page))
    await wait(0)
    const view = EditorView.findFromDOM(document.querySelector('.cm-content'))
    try {
      checkWorkbenchMode(view,doc,expected)
      if (next) {
        document.querySelector('#modes [data-mode='+next+']').click()
        await wait(0)
        checkWorkbenchMode(view,doc,next)
      }
      assert.equal(await window.formaSaveFile(),'')
      assert.deepEqual(postMessage.mock.calls.map(c=>c.arguments),next ? [[null],[next]] : [[null]])
    } finally {
      view?.destroy()
      window.close()
    }
  }
  await open('A','read','edit')
  await open('B','read','source')
  await open('A','edit','read')
  await open('B','source')
  await open('A','read')
  await open('invalid','read')
  await open('unavailable','read','edit')
  assert.equal(requests.length,0)
})

test('所有文件切换前保存各篇的光标和阅读位置，重开后独立恢复', async t => {
  const {doc,requests} = mockService(t)
  doc.local = true
  const interval = globalThis.setInterval
  t.mock.method(globalThis,'setInterval',(fn,delay)=>delay===1500 ? 0 : interval(fn,delay))
  const {EditorView} = await import('../../web/vendor.js')
  const positions = new Map()
  let page = 0
  async function open(id, mode, [cursor,top], next, layout) {
    doc.id = id
    const window = workbenchWindow('?surface=files')
    window.webkit = {messageHandlers:{
      formaFileMode:{postMessage:async()=>mode},
      formaFilePosition:{postMessage:async position=>{
        if (id==='unavailable') throw Error('位置不可用')
        if (position===null) return positions.get(id) ?? null
        // The outgoing page must await the bridge even if no text was edited.
        await wait(0)
        positions.set(id,structuredClone(position))
      }},
    }}
    await import('../../web/app.js?positionPage='+(++page))
    await wait(0)
    const view = EditorView.findFromDOM(document.querySelector('#editor .cm-content'))
    try {
      await new Promise(resolve=>window.requestAnimationFrame(resolve))
      checkWorkbenchMode(view,doc,mode)
      assert.equal(view.state.selection.main.head,cursor,id+' 光标')
      // jsdom has no line geometry. Exercise the pixel fallback here.
      assert.equal(view.scrollDOM.scrollTop,top,id+' 阅读位置')
      if (next) {
        // Selecting text to copy while reading must not overwrite the edit caret.
        const selection = view.state.readOnly ? {anchor:2,head:8} : {anchor:next[0]}
        view.dispatch({selection})
        view.scrollDOM.scrollTop = next[1]
        view.scrollDOM.dispatchEvent(new Event('scroll'))
        if (layout) {
          Object.defineProperty(view.scrollDOM,'clientHeight',{value:520})
          view.scrollDOM.getBoundingClientRect = ()=>({left:0,top:60,width:600})
          view.posAtCoords = layout
          view.coordsAtPos = ()=>({top:63})
        }
      }
      assert.equal(await window.formaSaveFile(),'')
      if (next && id!=='unavailable') {
        const saved = positions.get(id)
        assert.ok(saved,id+' 切换文档前应完成位置写入')
        assert.deepEqual([saved.cursor,saved.top],next)
        assert.deepEqual(Object.keys(saved).sort(),['anchor','cursor','offset','top'])
        assert.ok(Number.isSafeInteger(saved.anchor) && Number.isFinite(saved.offset))
      }
    } finally {
      view?.destroy()
      window.close()
    }
  }
  await open('A','edit',[0,0],[12,117])
  await open('B','source',[0,0],[32,260])
  await open('A','edit',[12,117])
  await open('B','source',[32,260])
  await open('A','read',[12,117],[12,359])
  await open('A','edit',[12,359])
  await open('anchored','edit',[0,0],[12,200],()=>27)
  assert.deepEqual(positions.get('anchored'),{cursor:12,anchor:27,offset:3,top:200})
  // CodeMirror receives the visible character, not the distant insertion point.
  const scroll = t.mock.method(EditorView,'scrollIntoView')
  await open('anchored','edit',[12,0])
  assert.deepEqual(scroll.mock.calls[0].arguments,[27,{y:'start',yMargin:3}])
  await open('detached','source',[0,0],[8,90],()=>{throw Error('布局已失效')})
  await open('detached','source',[8,90])
  positions.set('bad',{cursor:-1,anchor:0,offset:0,top:'wrong'})
  await open('bad','edit',[0,0])
  await open('unavailable','source',[0,0],[8,90])
  doc.text = '缩短'
  positions.set('short',{cursor:32,anchor:0,offset:0,top:0})
  await open('short','source',[doc.text.length,0])
  doc.text = '😀短'
  positions.set('emoji',{cursor:1,anchor:0,offset:0,top:0})
  await open('emoji','edit',[0,0])
  assert.equal(requests.length,0)
})

async function reopenAtPosition(t,text,position,images=[],mode='edit') {
  const window = workbenchWindow('?surface=files')
  document.body.classList.add('files-window')
  const {createEditor} = await import('../../web/editor.js')
  const {EditorView} = await import('../../web/vendor.js')
  const parent = document.querySelector('#editor')
  document.querySelector('#workbench').hidden = false
  const editor = createEditor(parent,text,()=>assert.fail('恢复位置不应修改正文'),
    images,'position-test',mode,position)
  const view = EditorView.findFromDOM(parent.querySelector('.cm-content'))
  t.after(()=>{view.destroy();window.close()})
  const scroller = view.scrollDOM
  Object.defineProperty(scroller,'clientHeight',{value:520,configurable:true})
  scroller.getBoundingClientRect = ()=>new DOMRect(0,60,600,520)
  view.posAtCoords = ()=>position.anchor
  const frame = ()=>new Promise(resolve=>window.requestAnimationFrame(resolve))
  const settle = async()=>{await frame();await frame()}
  return {editor,view,scroller,settle}
}

test('所有文件纯文字恢复后再保存，阅读位置不会逐次漂移', async t => {
  const position = {cursor:2,anchor:27,offset:7,top:935}
  const {editor,view,scroller,settle} = await reopenAtPosition(t,'正文\n'.repeat(120),position)
  // Initial layout put the same line one pixel higher than its saved offset.
  scroller.scrollTop = 936
  view.coordsAtPos = pos=>pos===position.anchor ? {top:60+942-scroller.scrollTop} : null
  await settle()
  assert.equal(scroller.scrollTop,935)
  assert.deepEqual(editor.position(),position)
})

for (const manual of [false,true]) {
  test('所有文件大图延迟加载后'+(manual?'不覆盖用户已滚动到的位置':'恢复图中位置并保留编辑光标'), async t => {
    const text = '# 说明\n\n![示例](大图.svg)\n\n## 关键边界\n\n正文'
    const position = {cursor:text.indexOf('界')+1,anchor:text.indexOf('!'),offset:-176,top:285}
    const {editor,view,scroller,settle} = await reopenAtPosition(t,text,position,[['大图.svg','diagram']])
    const image = scroller.querySelector('.md-image img')
    // Before the image loads, the page can scroll only to 113px. The image
    // starts at 109px in the document, so the saved point is 176px inside it.
    let loaded = false, top = 113
    Object.defineProperties(scroller,{
      scrollHeight:{get:()=>loaded?1033:633},
      scrollTop:{get:()=>top,set:y=>{top=Math.max(0,Math.min(y,scroller.scrollHeight-scroller.clientHeight))}},
    })
    image.getBoundingClientRect = ()=>new DOMRect(0,60+109-top,600,loaded?420:20)
    view.coordsAtPos = pos=>pos===position.anchor ? image.getBoundingClientRect() : null
    await settle()
    assert.equal(scroller.scrollTop,113)
    assert.deepEqual(editor.position(),position,'图片加载前切走应保留原位置')
    if (manual) {
      scroller.dispatchEvent(new window.WheelEvent('wheel',{bubbles:true,deltaY:-60}))
      scroller.scrollTop = 53
      scroller.dispatchEvent(new Event('scroll'))
    }
    loaded = true
    Object.defineProperties(image,{complete:{value:true},naturalWidth:{value:600},naturalHeight:{value:420}})
    image.dispatchEvent(new Event('load'))
    await settle()
    assert.equal(scroller.scrollTop,manual?53:position.top)
    assert.equal(view.state.selection.main.head,position.cursor)
    if (manual) assert.equal(editor.position().top,53)
    else assert.deepEqual(editor.position(),position)
  })
}

// jsdom does not lay out a WebView. Keep the actual editor, image widgets and
// resize listeners, supplying the viewport and positions of rendered content.
async function readingWindow(t,text,position,images=[]) {
  const page = await reopenAtPosition(t,text,position,images,'read')
  const {scroller,settle} = page
  let top = 0
  window.innerWidth = 800
  window.innerHeight = 520
  Object.defineProperties(scroller,{
    clientWidth:{get:()=>window.innerWidth}, clientHeight:{get:()=>window.innerHeight},
    scrollHeight:{get:()=>1200+(parseFloat(scroller.style.getPropertyValue('--file-tail'))||0)},
    scrollTop:{get:()=>top,set:y=>{top=Math.max(0,Math.min(y,scroller.scrollHeight-scroller.clientHeight))}},
  })
  scroller.getBoundingClientRect = ()=>new DOMRect(0,60,scroller.clientWidth,scroller.clientHeight)
  function resize(w,h=520) {
    window.innerWidth = w
    window.innerHeight = h
    const previous = top
    scroller.scrollTop = previous
    window.dispatchEvent(new Event('resize'))
    if (previous!==top) scroller.dispatchEvent(new Event('scroll'))
    return settle()
  }
  async function scrollTo(y) {
    scroller.dispatchEvent(new window.WheelEvent('wheel',{bubbles:true,deltaY:y-top}))
    scroller.scrollTop = y
    scroller.dispatchEvent(new Event('scroll'))
    await settle()
  }
  return {...page,resize,scrollTo}
}

async function readingDiagram(t,position) {
  const text = '![图](图.svg)\n\n'+'正文\n'.repeat(32)
  const page = await readingWindow(t,text,position,[['图.svg','diagram']])
  const {view,scroller} = page
  const image = scroller.querySelector('.md-image img')
  Object.defineProperties(image,{complete:{value:true},naturalWidth:{value:1200},naturalHeight:{value:600}})
  image.getBoundingClientRect = ()=>new DOMRect(0,60+20-scroller.scrollTop,scroller.clientWidth,scroller.clientWidth/2)
  view.coordsAtPos = pos=>pos===position.anchor ? image.getBoundingClientRect() : null
  await page.settle()
  return page
}

test('所有文件旧版图中位置在加载后换算为比例，收放侧栏保持在图中间', async t => {
  const position = {cursor:20,anchor:0,offset:-200,top:220}
  const {editor,scroller,resize} = await readingDiagram(t,position)
  assert.equal(scroller.scrollTop,220)
  assert.equal(editor.position().imageRatio,0.5)
  for (const width of [1000,600,800]) {
    await resize(width)
    assert.equal(scroller.scrollTop,20+width/4)
  }
})

test('所有文件手动滚回页首后调整窗口仍显示完整页首', async t => {
  const {editor,scroller,resize,scrollTo} = await readingDiagram(t,{cursor:20,anchor:0,offset:-200,top:220})
  await scrollTo(0)
  await resize(1000)
  assert.equal(scroller.scrollTop,0)
  assert.equal(editor.position().top,0)
})

test('所有文件跨宽度重开大图，手动滚动后立即切走保留新位置', async t => {
  // Saved halfway down a 300px image. It now opens 400px tall.
  const position = {cursor:20,anchor:0,offset:-150,top:170,imageRatio:0.5}
  const {editor,scroller,resize,scrollTo} = await readingDiagram(t,position)
  assert.equal(scroller.scrollTop,220)
  await scrollTo(320)
  const resizing = resize(1000)
  assert.equal(editor.position().imageRatio,0.75,'布局尚未稳定时切走应保留手动滚动后的位置')
  await resizing
  assert.equal(scroller.scrollTop,395)
  assert.equal(editor.position().cursor,position.cursor)
})

test('所有文件正文换行或窗口变高接近文末时，仍保留手动滚动到的原句', async t => {
  const text = '行文说明。'.repeat(100)
  const position = {cursor:2,anchor:0,offset:0,top:0}
  const {editor,view,scroller,resize,scrollTo,settle} = await readingWindow(t,text,position)
  // At the wider width the same character appears five lines earlier.
  const lineTop = ()=>scroller.clientWidth===800 ? 604 : 484
  view.coordsAtPos = pos=>pos===230 ?
    new DOMRect(320,60+lineTop()-scroller.scrollTop,14,24) : null
  view.posAtCoords = ()=>Math.abs(lineTop()-scroller.scrollTop)<24 ? 230 : 150
  await settle()
  await scrollTo(600)
  await resize(1000)
  assert.equal(scroller.scrollTop,480)
  await resize(1000,900)
  assert.equal(scroller.scrollTop,480,'文末没有足够高度时应补足空间')
  assert.equal(editor.position().anchor,230)
  await resize(800)
  assert.equal(scroller.scrollTop,600)
  assert.equal(scroller.scrollHeight,1200,'缩回窗口后不留下多余空白')
  assert.equal(editor.position().cursor,position.cursor)
})

test('所有文件共用图片预览、本篇与全部审阅，沿链接可逐级或直接返回正文', async t => {
  const window=workbenchWindow('?surface=files')
  const {doc,requests,edit}=mockService(t)
  t.mock.method(globalThis,'setInterval',()=>0)
  const q=selector=>document.querySelector(selector)
  const {EditorView}=await import('../../web/vendor.js')
  Object.assign(doc,{local:true,taskPendingCount:2,imageWindow:true,images:[['图.svg','svg']],
    text:'![图](图.svg)\n\n[目录](目录.md)\n\n正文'})
  doc.suggestions=[edit('正文','新版')]
  doc.review={scope:'task',documents:[
    {id:doc.id,name:doc.name,version:'v1',items:doc.suggestions},
    {id:'B',name:'目录.md',version:'v2',items:[{id:'2',batch:'y',before:'目录',after:'章节'}]},
  ],unavailable:[]}
  const late=Promise.withResolvers()
  doc.preview=({source})=>{
    if (!source) return Response.json({id:'b',kind:'markdown',name:'目录.md',text:'[章节](章节.md)'})
    if (source==='b') return Response.json({id:'c',kind:'markdown',name:'章节.md',text:'[缺失](缺失.md) [加载](加载.md)'})
    return Response.json({error:'文件不存在'},{status:404})
  }
  await import('../../web/app.js?filesPreview')
  await wait(0)
  const view=EditorView.findFromDOM(q('#editor .cm-content'))
  const preview=q('#fileViewer'),batch=q('#taskReview')
  for (const dialog of [preview,batch]) {
    dialog.showModal=()=>{ dialog.open=true }
    dialog.close=()=>{ dialog.open=false; dialog.dispatchEvent(new Event('close')) }
  }
  t.after(()=>{ if (preview.open) preview.close(); view.destroy(); window.close() })
  assert.equal(q('#pendingScope').textContent,'本篇')
  assert.equal(q('#pendingCount').textContent,'1')
  assert.equal(q('#taskPendingCount').textContent,'2')
  assert(!q('#taskPending').hidden)
  await q('#pending').onclick()
  assert(!q('#review').hidden)
  q('#done').click()
  await q('#taskPending').onclick()
  assert(batch.open)
  assert.equal(q('#trCount').textContent,'已选 2 条')
  q('#trClose').click()
  const image=q('#editor .md-image img')
  Object.defineProperties(image,{naturalWidth:{value:1000},naturalHeight:{value:500}})
  image.dispatchEvent(new Event('load'))
  image.click()
  await wait(0)
  assert.deepEqual(requests.at(-1),{route:'./imagewindow',imageId:'svg',documentId:doc.id})
  const open=async selector=>{ q(selector+' a.md-link').click(); await wait(5) }
  await open('#editor')
  assert(preview.open && q('#backFile').hidden)
  const first=q('#fileReader .cm-scroller')
  first.scrollTop=265
  await open('#fileReader')
  assert.equal(q('#fileCaption').textContent,'章节.md')
  assert(!q('#backFile').hidden)
  await open('#fileReader')
  assert.match(q('#fileReader').textContent,/文件不存在/)
  q('#backFile').click()
  assert.equal(q('#fileCaption').textContent,'章节.md')
  const load=doc.preview
  doc.preview=()=>late.promise
  await open('#fileReader')
  q('#backFile').click()
  q('#backFile').click()
  assert.equal(q('#fileReader .cm-scroller'),first)
  assert.equal(first.scrollTop,265)
  late.resolve(Response.json({id:'d',kind:'markdown',name:'迟到.md',text:'迟到'}))
  await wait(5)
  assert.equal(q('#fileCaption').textContent,'目录.md')
  assert(q('#backFile').hidden)
  doc.preview=load
  await open('#fileReader')
  q('#closeFileViewer').click()
  assert(!preview.open && !q('#fileReader .cm-editor'))
  assert.equal(view.state.doc.toString(),doc.text)
  assert(!requests.some(r=>r.route==='./save'))
  await open('#editor')
  assert(q('#backFile').hidden)
})

test('点文件名转到所选批次的本篇建议，再打开恢复勾选、展开和滚动，刷新不复用旧状态', async t=>{
  const window=workbenchWindow()
  t.mock.method(globalThis,'setInterval',()=>0)
  const {doc,requests}=mockService(t)
  const q=selector=>document.querySelector(selector)
  const before='今天到[目录](docs/index.md)看第一章。',after=before.replace('一','二')
  const items=['x','y'].map(batch=>({id:batch,batch,before,after,start:0,end:before.length}))
  const target={id:'B',name:'甲/稿.md',version:'v2',items}
  doc.review={scope:'task',documents:[target],unavailable:[]}
  doc.openReview=()=>Response.json({error:'建议已变化'},{status:409})
  await import('../../web/app.js?jumpReview')
  // Each test has a fresh DOM, but Node caches zoom.js and its dialog.
  if (!q('#imageViewer')) await import('../../web/zoom.js?jumpReview')
  await wait(0)
  const dialog=q('#taskReview'), mode=q('#trMode')
  dialog.showModal=()=>{dialog.open=true}
  dialog.close=()=>{dialog.open=false}
  const {EditorView}=await import('../../web/vendor.js')
  const view=EditorView.findFromDOM(q('#editor .cm-content'))
  t.after(()=>{view.destroy();window.close()})
  const open=()=>q('#taskPending').onclick()
  await open()
  mode.value='batch'
  mode.dispatchEvent(new Event('change'))
  const groups=()=>[...document.querySelectorAll('#trList > .tr-line > details')]
  const [first,second]=groups()
  first.open=second.open=true
  first.querySelector('summary + .tr-line input').click()
  const button=second.querySelector('.tr-file')
  await button.onclick(new Event('click'))
  assert.ok(dialog.open && !button.closest('details').open)
  assert.match(q('#trStatus').textContent,/建议已变化/)
  assert(q('#trStatus.warning'))
  assert.equal(doc.id,'A')
  doc.openReview=body=>{
    assert.deepEqual(body,{id:'B',name:target.name,version:'v2',scope:'task',suggestionId:'y',documentId:'A'})
    Object.assign(doc,{id:'B',name:'稿.md',version:'v2',text:before,suggestions:items})
    return Response.json(doc)
  }
  q('.tr-body').scrollTop=123
  await button.onclick(new Event('click'))
  assert.ok(!dialog.open && !q('#review').hidden,q('#trStatus').textContent+' '+JSON.stringify(requests.at(-1)))
  assert.equal(q('#position').textContent,'2 / 2')
  assert.equal(q('#original del').textContent,'一')
  assert.equal(q('#proposed ins').textContent,'二')
  assert.equal(q('#original').textContent,before)
  assert.equal(q('#proposed').textContent,after)
  assert.equal(view.state.doc.toString(),before)
  target.items=[items[1],{...items[0],id:'new',batch:'z'}]
  await open()
  assert.equal(mode.value,'batch')
  assert.equal(q('.tr-body').scrollTop,123)
  assert.deepEqual(groups().map(d=>d.open),[true,false])
  assert.equal(q('#trCount').textContent,'已选 1 条')
  assert.ok(!q('.tr-file').closest('details').open)
  q('.tr-file').closest('summary').click()
  await wait(5)
  assert.equal(q('.tr-before del').textContent,'一')
  assert.equal(q('.tr-after ins').textContent,'二')
  assert.ok(dialog.open)
  assert.equal(requests.filter(r=>r.route==='./taskopen').length,2)
  await q('#trRefresh').onclick()
  assert.equal(q('#trCount').textContent,'已选 0 条')
})

test('所有文件切换后一次性接续本篇审阅，恢复选择仅限相同任务',async t=>{
  const window=workbenchWindow('?surface=files')
  t.mock.method(globalThis,'setInterval',()=>0)
  const {doc,edit}=mockService(t)
  const q=s=>document.querySelector(s)
  const item=edit('次级标题','新标题')
  const panel={scope:'task',mode:'path',scroll:0,picked:[],expanded:[]}
  window.webkit={messageHandlers:{formaReviewState:{postMessage:async()=>JSON.stringify({
    id:doc.id,suggestionId:item.id,panel,
  })}}}
  doc.local=true
  doc.taskPendingCount=1
  doc.suggestions=[item]
  doc.review={scope:'task',documents:[{id:doc.id,name:doc.name,items:[item]}],unavailable:[]}
  await import('../../web/app.js?fileReviewJump')
  await wait(0)
  const {EditorView}=await import('../../web/vendor.js')
  const view=EditorView.findFromDOM(q('#editor .cm-content'))
  t.after(()=>{view.destroy();window.close()})
  assert.equal(q('#pending').getAttribute('aria-pressed'),'true')
  assert.equal(q('#proposed').textContent,'新标题')
  q('#taskReview').showModal=()=>{q('#taskReview').open=true}
  await q('#taskPending').onclick()
  assert.equal(q('#trCount').textContent,'已选 0 条')
})

test('全部文档常规打开时全选，切换分组保留选择，刷新和处理后不自动勾选', async t => {
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=selector=>document.querySelector(selector)
  const dialog=q('#taskReview'),all=q('#trAll'),mode=q('#trMode')
  dialog.showModal=()=>{ dialog.open=true }
  dialog.close=()=>{ dialog.open=false }
  const data={scope:'task',documents:[
    {id:'a',name:'介绍.md',version:'v1',items:[{id:'1',batch:'x'}]},
    {id:'b',name:'材料/介绍.md',version:'v2',items:[{id:'2',batch:'x'},{id:'3',batch:'y',conflict:true}]},
  ],unavailable:['无法读取.md']}
  const submitted=[]
  setupTaskReview(async()=>data,async()=>true,async body=>{
    submitted.push(body)
    return {processed:1,failed:[]}
  })
  const open=async()=>{
    await q('#taskPending').onclick()
    assert.ok(dialog.open)
    assert.ok(all.checked && !all.indeterminate)
    assert.equal(q('#trCount').textContent,'已选 3 条')
    assert.equal(q('#trTotal').textContent,'2 篇文档 · 3 条建议')
    assert.ok([...document.querySelectorAll('#trList input')].every(box=>box.checked))
    assert.ok(!q('#trAccept').disabled && !q('#trReject').disabled)
  }
  const clear=()=>{
    assert.ok(!all.checked && !all.indeterminate)
    assert.equal(q('#trCount').textContent,'已选 0 条')
    assert.ok(q('#trAccept').disabled && q('#trReject').disabled)
  }
  await open()
  assert.match(q('#trList').textContent,/无法读取.md/)
  q('#trList input[aria-label="材料"]').click()
  assert.ok(all.indeterminate)
  mode.value='batch'
  mode.dispatchEvent(new Event('change'))
  assert.equal(q('#trCount').textContent,'已选 1 条')
  assert.ok(q('#trList input').indeterminate)
  const confirm=t.mock.method(globalThis,'confirm',()=>false)
  await q('#trReject').onclick()
  assert.match(confirm.mock.calls[0].arguments[0],/拒绝 1 篇文档中的 1 条/)
  assert.equal(submitted.length,0)
  assert.equal(q('#trCount').textContent,'已选 1 条')
  confirm.mock.mockImplementation(()=>true)
  await q('#trAccept').onclick()
  assert.deepEqual(submitted[0].selection,[{id:'a',name:'介绍.md',version:'v1',ids:['1']}])
  clear()
  q('#trClose').click()
  await open()
  all.click()
  clear()
  all.click()
  assert.ok(all.checked)
  await q('#trRefresh').onclick()
  clear()
  q('#trClose').click()
  data.documents=[]
  data.unavailable=[]
  await q('#taskPending').onclick()
  clear()
  assert.ok(all.disabled)
  assert.match(q('#trList').textContent,/暂无待审建议/)
  assert.ok(q('#trToggleAll').disabled)
  assert.equal(submitted.length,1)
})

test('同一时间的批次和文件在跳转前后顺序一致，切换任务不沿用原选择', async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  q('#taskReview').showModal=()=>{q('#taskReview').open=true}
  q('#taskReview').close=()=>{q('#taskReview').open=false}
  const docs=['Z','B','A'].map(id=>({id,name:id+'.md',items:[{id,batch:id==='Z'?'first':'second',submittedAt:100}]}))
  const data={scope:'a',documents:docs,unavailable:[]}
  setupTaskReview(async()=>data,async()=>true,null,async()=>{})
  const open=()=>q('#taskPending').onclick()
  await open()
  q('#trAll').click()
  q('#trMode').value='batch'
  q('#trMode').dispatchEvent(new Event('change'))
  q('#trToggleAll').click()
  const names=()=>[...document.querySelectorAll('.tr-file .tr-name')].map(el=>el.textContent)
  const order=names()
  await q('.tr-file').onclick(new Event('click'))
  docs.reverse()
  await open()
  assert.deepEqual(names(),order)
  assert.ok(!q('#trAll').checked)
  await q('.tr-file').onclick(new Event('click'))
  data.scope='b'
  await open()
  assert.ok(q('#trAll').checked)
  assert.ok(!q('#trList details').open)
})

test('批量审阅可一次收放多层目录和提交批次，保留勾选与单独审阅状态', async t => {
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const button=q('#trToggleAll'),mode=q('#trMode')
  q('#taskReview').showModal=()=>{ q('#taskReview').open=true }
  const request=t.mock.fn(async()=>({unavailable:[],documents:[
    {name:'目录/子目录/甲.md',items:[{id:'1',batch:'x',conflict:true},{id:'2',batch:'y'}]},
    {name:'乙.md',items:[{id:'3',batch:'x'}]},
  ]}))
  const submit=t.mock.fn()
  setupTaskReview(request,async()=>true,submit)
  await q('#taskPending').onclick()
  q('#trList input[aria-label="乙.md"]').click()
  for (const group of ['path','batch']) {
    mode.value=group
    mode.dispatchEvent(new Event('change'))
    const rows=[...document.querySelectorAll('#trList .tr-line > details')]
    const individual=q('.tr-change details')
    assert.ok(rows.length>=4)
    assert.equal(button.textContent.trim(),'全部展开')
    button.click()
    assert.ok(rows.every(row=>row.open))
    assert.equal(button.textContent.trim(),'全部折叠')
    assert.equal(button.getAttribute('aria-expanded'),'true')
    assert.ok(!individual.open)
    individual.open=true
    rows.at(-1).open=false
    await wait(0)
    assert.equal(button.textContent.trim(),'全部展开')
    button.click()
    assert.ok(rows.every(row=>row.open))
    button.click()
    assert.ok(rows.every(row=>!row.open))
    assert.equal(button.getAttribute('aria-expanded'),'false')
    assert.ok(individual.open)
    assert.ok(q('#trAll').indeterminate)
    assert.equal(q('#trCount').textContent,'已选 2 条')
  }
  assert.equal(request.mock.callCount(),1)
  assert.equal(submit.mock.callCount(),0)
})

test('批量审阅可逐条勾选，同篇的其他建议不随之提交', async t => {
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const all=q('#trAll'),mode=q('#trMode'),expand=q('#trToggleAll')
  q('#taskReview').showModal=()=>{ q('#taskReview').open=true }
  const file={id:'a',name:'材料/甲.md',version:'v1'}
  const items=[{id:'1',batch:'x'},{id:'2',batch:'x',conflict:true},{id:'3',batch:'y'}]
  const submit=t.mock.fn(async()=>({processed:1,failed:[]}))
  setupTaskReview(async()=>({unavailable:[],documents:[{...file,items}]}),async()=>true,submit)
  await q('#taskPending').onclick()
  expand.click()
  const suggestions=()=>[...document.querySelectorAll('.tr-change input')]
  const selected=()=>suggestions().map(box=>box.checked)
  const folder=q('input[aria-label="材料"]'),doc=q('input[aria-label="甲.md"]')
  assert.deepEqual(selected(),[true,true,true])
  suggestions()[1].click()
  assert.ok(doc.indeterminate && folder.indeterminate && all.indeterminate)
  assert.equal(q('#trCount').textContent,'已选 2 条')
  doc.click()
  assert.deepEqual(selected(),[true,true,true])
  folder.click()
  assert.deepEqual(selected(),[false,false,false])
  assert.ok(q('#trAccept').disabled && q('#trReject').disabled)
  suggestions()[0].click()
  expand.click()
  mode.value='batch'
  mode.dispatchEvent(new Event('change'))
  expand.click()
  assert.deepEqual(selected(),[true,false,false])
  assert.ok(q('#trList input').indeterminate)
  const sending=q('#trAccept').onclick()
  assert.ok(suggestions().every(box=>box.disabled))
  await sending
  assert.deepEqual(submit.mock.calls[0].arguments[0].selection,[{...file,ids:['1']}])
  expand.click()
  assert.deepEqual(selected(),[false,false,false])
  suggestions()[1].click()
  await q('#trReject').onclick()
  const rejected=submit.mock.calls[1].arguments[0]
  assert.equal(rejected.individual,false)
  assert.equal(rejected.decision,'reject')
  assert.deepEqual(rejected.selection,[{...file,ids:['2']}])
})

test('按决策复核跨文档只显示一次原话与决策，保留同名分组、待确认事项和未关联的建议',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const mode=q('#trMode'),list=q('#trList'),all=q('#trAll')
  q('#taskReview').showModal=()=>{ q('#taskReview').open=true }
  const requests=['保留 <img src=x> 原话\n  和换行','改成周三','还要标注时间']
  const spec={group:'a',feature:'会议',requests,constraints:'只修改通知',decision:'date',title:'日期',
    choice:'沿用本周',limit:'不支持跨周',evidence:'核对通知与日历',change:'原定周二，现改周三',
    review:{expected:'两处日期一致',findings:'两篇均已调整',open:'是否注明 <b>时区</b>？',gap:'未核对跨时区邀请'}}
  const other={group:'b',feature:'会议',requests:['另一次会议'],decision:'date',title:'日期',evidence:'核对议程'}
  const docA={id:'a',name:'A/通知.md',version:'v1'},docB={id:'b',name:'B/通知.md',version:'v2'}
  const documents=[
    {...docA,items:[{id:'1',batch:'x',spec},{id:'2',batch:'x',spec:other},{id:'3',batch:'y'}]},
    {...docB,items:[{id:'4',batch:'x',spec},{id:'5',batch:'x',spec}]},
  ]
  const submit=t.mock.fn(async()=>({processed:3,failed:[]}))
  setupTaskReview(async()=>({scope:'task',unavailable:[],documents}),async()=>true,submit)
  await q('#taskPending').onclick()
  assert.equal(mode.value,'path')
  const switchTo=value=>{ mode.value=value;mode.dispatchEvent(new Event('change')) }
  switchTo('spec')
  assert.equal(mode.selectedOptions[0].textContent,'按决策复核')
  const features=list.querySelectorAll('.tr-feature')
  assert.equal(features.length,2)
  assert.equal(list.querySelectorAll('.tr-decision').length,2)
  const first=features[0],decision=first.querySelector('.tr-decision')
  assert.ok(first.open && !first.querySelector('.tr-requests').open && decision.open)
  assert.equal(first.querySelector('.tr-cases'),null)
  assert.deepEqual([...first.querySelectorAll('.tr-requests dd')].map(el=>el.textContent),[...requests,spec.constraints])
  assert.match(first.textContent,/原话与约束（送审方提供）.*原始需求/)
  assert.match(first.textContent,/已确认约束只修改通知/)
  assert.equal(decision.querySelector('.tr-amount').textContent,'3 条')
  assert.deepEqual([...decision.querySelectorAll('.tr-notes dd')].map(el=>el.textContent),
    [spec.change,spec.choice,spec.review.open,spec.review.gap])
  assert.equal(decision.querySelector('.tr-open').closest('details'),decision)
  const evidence=decision.querySelector('.tr-evidence')
  assert.ok(!evidence.open)
  assert.equal(evidence.querySelector('summary').textContent,'AI 复核意见与 2 篇文档')
  evidence.querySelector('summary').click()
  assert.ok(evidence.open)
  assert.match(evidence.textContent,/复核意见由送审方提供/)
  assert.deepEqual([...evidence.querySelectorAll('dd')].map(el=>el.textContent),
    [spec.limit,spec.review.expected,spec.review.findings,spec.evidence])
  assert.deepEqual([...evidence.querySelectorAll('.tr-file .tr-name')].map(el=>el.textContent),[docA.name,docB.name])
  assert.ok([...evidence.querySelectorAll('.tr-file')].every(btn=>!btn.closest('details').open))
  assert.equal(list.querySelector('img,b'),null)
  assert.match(features[1].querySelector('.tr-notes').textContent,/没有独立复核记录/)
  const files=features[1].querySelector('.tr-evidence')
  assert.ok(!files.open)
  assert.equal(files.querySelector('summary').textContent,'查看 1 篇文档')
  assert.equal(files.querySelector('dd').textContent,other.evidence)
  assert.equal(files.querySelector('.tr-file .tr-name').textContent,docA.name)
  assert.equal(list.querySelectorAll('.tr-change').length,5)
  const legacy=q('input[aria-label="未关联决策"]')
  legacy.click()
  assert.equal(q('#trCount').textContent,'已选 4 条')
  all.click()
  all.click()
  decision.parentElement.querySelector('input').click()
  assert.equal(q('#trCount').textContent,'已选 3 条')
  assert.ok(all.indeterminate && !legacy.checked)
  switchTo('batch')
  switchTo('spec')
  assert.equal(q('#trCount').textContent,'已选 3 条')
  assert.equal(submit.mock.callCount(),0)
  await q('#trAccept').onclick()
  assert.deepEqual(submit.mock.calls[0].arguments[0].selection,[{...docA,ids:['1']},{...docB,ids:['4','5']}])
  assert.equal(q('#trCount').textContent,'已选 0 条')
})

test('按决策复核只预告仍有效的关键决策，出处折叠，索引异常与接受结果同时可见',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  q('#taskReview').showModal=()=>{q('#taskReview').open=true}
  const index={key:'internal-key',summary:'页内预览 <img> 链接',status:'现行',source:'docs/预览.md'}
  const spec={group:'g',feature:'链接',requests:['保留原稿'],decision:'preview',title:'预览',index,
    review:{expected:'原稿不变',findings:'已核对预览'}}
  const data={scope:'task',unavailable:[],documents:[
    {id:'a',name:'docs/预览.md',version:'1',items:[{id:'1',spec},
      {id:'2',spec:{...spec,decision:'wording',title:'润色',index:false}}]},
    {id:'b',name:'B.md',version:'2',items:[{id:'3',spec}]},
  ]}
  const warning='关键决策索引未更新。'
  const submit=t.mock.fn(async()=>({processed:3,failed:[],warning}))
  setupTaskReview(async()=>data,async()=>true,submit)
  await q('#taskPending').onclick()
  q('#trMode').value='spec'
  q('#trMode').dispatchEvent(new Event('change'))
  assert.equal(q('#trList').textContent.match(/关键决策/g).length,1)
  assert.equal(q('.tr-notes dd').textContent,'本项全部接受后记入索引（现行）\n'+index.summary)
  assert.equal(q('#trList img'),null)
  assert.ok(!q('.tr-evidence').open && !q('#trList').textContent.includes(index.key))
  assert.ok(q('.tr-evidence').textContent.includes('决策出处'+index.source))
  data.documents[1].items[0].spec={...spec,stale:true}
  await q('#trRefresh').onclick()
  assert.ok(q('.tr-stale') && !q('#trList').textContent.includes(index.summary))
  assert.ok(!q('#trList').textContent.includes('决策出处'))
  assert.equal(submit.mock.callCount(),0)
  q('#trAll').click()
  await q('#trAccept').onclick()
  assert.equal(q('#trStatus').textContent,'已接受 3 条。 '+warning)
  assert(q('#trStatus.warning'))
  await q('#trRefresh').onclick()
  assert(!q('#trStatus.warning'))
})

test('技术贡献只随有效的工程依据在明细中出现，沿用原决策且无需额外选择',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  q('#taskReview').showModal=()=>{q('#taskReview').open=true}
  const contribution={summary:'页内查看 <img> 文档时原稿保留',evidence:'docs/engineering/文档与存储/恢复工作台.md',
    key:'private-key',decision:'previous-id'}
  const spec={group:'g',feature:'链接',requests:['保留原稿'],decision:'preview',title:'预览',index:false,
    review:{expected:'原稿不变',findings:'已核对预览'},evidence:'安装版点击预览',contribution}
  const items=[{id:'1',spec}]
  const data={scope:'task',unavailable:[],documents:[{id:'a',name:'说明.md',version:'1',items}]}
  const submit=t.mock.fn()
  setupTaskReview(async()=>data,async()=>true,submit)
  await q('#taskPending').onclick()
  q('#trMode').value='spec'
  q('#trMode').dispatchEvent(new Event('change'))
  const details=q('.tr-evidence')
  assert.ok(!details.open && !q('.tr-notes'))
  assert.equal(q('#trCount').textContent,'已选 1 条')
  details.querySelector('summary').click()
  assert.equal(details.open,true)
  assert.ok(details.textContent.includes('技术贡献'+contribution.summary))
  assert.ok(details.textContent.includes('验证出处'+contribution.evidence))
  assert.ok(!details.querySelector('img') && !details.textContent.includes(contribution.key))
  assert.ok(!details.textContent.includes(contribution.decision))
  for (const changed of [{stale:true},{contribution:false},{contribution:{summary:contribution.summary}},
    {review:undefined},{review:{...spec.review,open:'如何处理？'}},{evidence:undefined}]) {
    items[0].spec={...spec,...changed}
    await q('#trRefresh').onclick()
    assert.ok(!q('#trList').textContent.includes('技术贡献'))
    assert.ok(!q('#trList').textContent.includes(contribution.summary))
    assert.ok(!q('#trList').textContent.includes(contribution.evidence))
  }
  assert.equal(submit.mock.callCount(),0)
})

test('按决策复核先展示同批体验用例，保存和改选不改变勾选或自动接受，原话默认折叠',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const dialog=q('#taskReview'),mode=q('#trMode')
  dialog.showModal=()=>{dialog.open=true}
  dialog.close=()=>{dialog.open=false}
  const cases=[{action:'打开 <img src=x> 链接',expected:'原稿保留'},{action:'点返回',expected:'位置不变'}]
  const spec={group:'g',feature:'链接预览',cases,requests:['保持原稿'],decision:'show',title:'打开预览',
    review:{expected:'保留原稿',findings:'模拟链接',gap:'未验证输入'}}
  const data={scope:'task',unavailable:[],documents:[
    {id:'a',name:'A.md',version:'v1',items:[{id:'1',batch:'g',spec},{id:'2',batch:'g',spec:{...spec,decision:'back',title:'回到原稿'}}]},
    {id:'b',name:'B.md',version:'v2',items:[{id:'3',batch:'g',spec}]}
  ]}
  const sent=[],feedback=[null,null]
  let fail=false
  const submit=t.mock.fn()
  setupTaskReview(async(route,body)=>{
    if (route==='taskreview') return structuredClone(data)
    assert.equal(route,'taskfeedback')
    sent.push(body)
    if (fail) throw new Error('请刷新后重试。')
    const {index,group,scope,...answer}=body
    feedback[index]=answer
    for (const doc of data.documents) for (const s of doc.items) s.spec.feedback=feedback
    return {feedback:[...feedback]}
  },async()=>true,submit)
  const change=value=>{mode.value=value;mode.dispatchEvent(new Event('change'))}
  await q('#taskPending').onclick()
  q('#trAll').click()
  change('spec')
  assert.equal(document.querySelectorAll('.tr-cases').length,1)
  assert.equal(document.querySelectorAll('.tr-cases li').length,2)
  assert.ok(q('.tr-cases').open && !q('.tr-requests').open && !q('.tr-evidence').open)
  assert.equal(q('.tr-feature').children[1],q('.tr-cases'))
  assert.equal(q('.tr-step').textContent,cases[0].action)
  assert.match(q('.tr-expected').textContent,/原稿保留/)
  const button=(label,n=0)=>[...document.querySelectorAll('.tr-cases button')].filter(b=>b.textContent===label)[n]
  button('需要调整').click()
  assert.equal(document.activeElement,q('.tr-cases textarea'))
  button('取消').click()
  assert.equal(document.activeElement,button('需要调整'))
  assert.equal(sent.length,0)
  button('需要调整').click()
  const note='  不要打开 <script>  '
  q('.tr-cases textarea').value=note
  fail=true
  await button('保存反馈').onclick()
  assert.match(q('#trStatus').textContent,/未保存/)
  assert(q('#trStatus.warning'))
  assert.equal(document.activeElement,q('.tr-cases textarea'))
  assert.equal(q('.tr-cases textarea').value,note)
  assert.equal(q('.tr-edit-feedback').hidden,false)
  change('path')
  change('spec')
  assert.equal(q('.tr-edit-feedback').hidden,false)
  assert.equal(q('.tr-cases textarea').value,note)
  fail=false
  await button('保存反馈').onclick()
  assert.deepEqual(sent.at(-1),{group:'g',scope:'task',index:0,result:'adjust',note:note.trim()})
  assert.equal(q('.tr-comment').textContent,note.trim())
  assert.equal(q('.tr-cases img,.tr-cases script'),null)
  assert.match(q('.tr-cases summary').textContent,/1 条需要调整/)
  assert.match(q('#trStatus').textContent,/原会话/)
  assert(!q('#trStatus.warning'))
  await button('跳过',1).onclick()
  assert.equal(feedback[1].result,'skip')
  change('batch')
  assert.equal(q('.tr-name').textContent,'历史提交 · g')
  change('spec')
  assert.equal(button('跳过',1).getAttribute('aria-pressed'),'true')
  assert.equal(button('需要调整').getAttribute('aria-pressed'),'true')
  assert.equal(q('#trCount').textContent,'已选 0 条')
  q('#trToggleAll').click()
  assert.ok(q('.tr-cases').open && q('.tr-requests').open)
  await button('符合预期').onclick()
  assert.deepEqual(feedback[0],{result:'ok'})
  assert.ok(q('.tr-comment').hidden)
  q('#trToggleAll').click()
  assert.ok(!q('.tr-cases').open)
  await q('#trRefresh').onclick()
  assert.ok(!q('.tr-cases').open && !q('.tr-requests').open)
  assert.equal(button('符合预期').getAttribute('aria-pressed'),'true')
  spec.casesStale=true
  await q('#trRefresh').onclick()
  assert.match(q('.tr-cases summary').textContent,/历史体验用例/)
  assert.equal(q('.tr-cases button'),null)
  assert.equal(submit.mock.callCount(),0)
})

test('未保存的调整说明按条找回，关闭、切篇和处理建议须等保存或取消',async t=>{
  const window=workbenchWindow('?surface=files')
  t.mock.method(globalThis,'setInterval',()=>0)
  const {doc,requests}=mockService(t)
  const q=s=>document.querySelector(s)
  const cases=[1,2].map(n=>({action:'体验 '+n,expected:'预期 '+n}))
  const spec={group:'g',feature:'查阅',decision:'show',title:'显示',requests:['查阅'],cases}
  const item={id:'1',spec,batch:'g',before:'原文',after:'建议',conflict:true}
  doc.review={scope:'task',documents:[{id:'B',name:'B.md',items:[item]}],unavailable:[]}
  doc.openReview=()=>Response.json({native:true})
  doc.local=true
  doc.taskPendingCount=1
  const result=Promise.withResolvers()
  doc.feedback=()=>result.promise
  await import('../../web/app.js?unsavedFeedback')
  await wait(0)
  const {EditorView}=await import('../../web/vendor.js')
  const view=EditorView.findFromDOM(q('#editor .cm-content'))
  t.after(()=>{view.destroy();window.close()})
  const dialog=q('#taskReview'), mode=q('#trMode')
  dialog.showModal=()=>{dialog.open=true}
  dialog.close=()=>{dialog.open=false}
  const regroup=value=>{mode.value=value;mode.dispatchEvent(new Event('change'))}
  const cancel=()=>dialog.dispatchEvent(new Event('cancel',{cancelable:true}))
  const note=index=>document.querySelectorAll('.tr-cases textarea')[index]
  const action=(label,index=0)=>[...document.querySelectorAll('.tr-cases button')].filter(b=>b.textContent===label)[index]
  await q('#taskPending').onclick()
  regroup('spec')
  for (const index of [0,1]) {
    action('需要调整',index).click()
    note(index).value='请调整第 '+(index+1)+' 处'
    note(index).dispatchEvent(new Event('input'))
  }
  q('#trAll').click()
  regroup('path')
  await q('.tr-file').onclick(new Event('click'))
  assert.ok(dialog.open)
  assert.equal(mode.value,'spec')
  assert.equal(document.activeElement,note(0))
  assert.equal(note(0).value,'请调整第 1 处')
  assert.match(q('#trStatus').textContent,/保存.*取消/)
  assert.equal(q('#trCount').textContent,'已选 0 条')
  const pending=action('保存反馈').onclick()
  assert.equal(cancel(),false)
  q('#trClose').click()
  assert.ok(dialog.open)
  result.resolve(Response.json({error:'用例已变化，请刷新。'},{status:409}))
  await pending
  assert.match(q('#trStatus').textContent,/未保存/)
  action('取消').click()
  assert.equal(q('#trStatus').textContent,'')
  q('#trToggleAll').click()
  q('#trToggleAll').click()
  assert.equal(cancel(),false)
  assert.ok(q('.tr-feature').open && q('.tr-cases').open)
  assert.equal(document.activeElement,note(1))
  assert.equal(note(1).value,'请调整第 2 处')
  assert.match(await window.formaSaveFile(),/反馈|调整说明/)
  assert.equal(window.dispatchEvent(new Event('beforeunload',{cancelable:true})),false)
  q('#trAll').click()
  await q('#trRefresh').onclick()
  await q('#trAccept').onclick()
  await q('#trRetry').onclick()
  q('#trClose').click()
  assert.ok(dialog.open)
  assert.deepEqual(requests.map(r=>r.route),['./taskreview','./taskfeedback'])
  assert.equal(note(1).value,'请调整第 2 处')
  doc.feedback=()=>Response.json({feedback:[null,{result:'adjust',note:note(1).value}]})
  await action('保存反馈',1).onclick()
  action('需要调整',1).click()
  assert.equal(cancel(),true,'只查看已保存的说明无需再次保存')
  action('取消',1).click()
  assert.match(q('#trStatus').textContent,/反馈已保存/)
  assert.equal(await window.formaSaveFile(),'')
  assert.equal(window.dispatchEvent(new Event('beforeunload',{cancelable:true})),true)
  q('#trAll').click()
  q('#trClose').click()
  assert.ok(!dialog.open)
  spec.casesStale=true
  await q('#taskPending').onclick()
  assert.ok(q('#trAll').checked)
  assert.ok(!q('.tr-cases textarea'))
  doc.review=null
  await q('#trRefresh').onclick()
  assert.ok(q('#trStatus.warning'))
  assert.equal(cancel(),true)
  q('#trClose').click()
  assert.ok(!dialog.open)
})

test('反馈保存和跳转失败后只在用户没有移走焦点时返回原操作',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const dialog=q('#taskReview'), mode=q('#trMode')
  dialog.showModal=()=>{dialog.open=true}
  const spec={group:'g',feature:'查阅',decision:'show',title:'显示',requests:['查阅'],cases:[{action:'试用',expected:'原稿还在'}]}
  const data={scope:'task',documents:[{id:'B',name:'B.md',items:[{id:'1',spec}]}],unavailable:[]}
  const waitFor=Promise.withResolvers()
  setupTaskReview(async route=>route==='taskreview' ? data : waitFor.promise,async()=>true,null,
    async()=>{ throw Error('打开失败') })
  await q('#taskPending').onclick()
  mode.value='spec'
  mode.dispatchEvent(new Event('change'))
  const ok=q('.tr-responses button')
  ok.focus()
  const saving=ok.onclick()
  assert(document.activeElement===q('#trStatus'))
  const summary=q('.tr-decision summary')
  summary.focus()
  waitFor.resolve({feedback:[{result:'ok'}]})
  await saving
  assert.equal(ok.getAttribute('aria-pressed'),'true')
  assert(document.activeElement===summary)
  q('.tr-evidence').open=true
  const file=q('.tr-file')
  file.focus()
  const jump=file.onclick(new Event('click'))
  assert(document.activeElement===q('#trStatus'))
  await jump
  assert.match(q('#trStatus').textContent,/打开失败/)
  assert(document.activeElement===file)
})

test('批量审阅加载中关闭后可立即重开，旧结果不覆盖新选择',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const dialog=q('#taskReview')
  dialog.showModal=()=>{dialog.open=true}
  dialog.close=()=>{dialog.open=false}
  const started=Promise.withResolvers(),first=Promise.withResolvers(),refresh=Promise.withResolvers()
  const data={scope:'task',documents:[{id:'A',name:'A.md',version:'v2',items:[{id:'a'},{id:'b'}]}],unavailable:[]}
  const pending=[first.promise,data,refresh.promise]
  const decisions=[]
  setupTaskReview(async()=>{
    started.resolve()
    return pending.shift() ?? data
  },async()=>true,async body=>{
    decisions.push(body)
    return {processed:1,failed:[]}
  })
  const old=q('#taskPending').onclick()
  await started.promise
  q('#trClose').click()
  await q('#taskPending').onclick()
  assert(dialog.open && q('#trAll').checked)
  const stale=q('#trRefresh').onclick()
  q('#trClose').click()
  await q('#taskPending').onclick()
  q('#trToggleAll').click()
  q('.tr-change input').click()
  refresh.reject(Error('上次刷新失败'))
  await stale
  first.resolve({...data,documents:[]})
  await old
  assert.equal(q('#trStatus').textContent,'')
  assert(q('#trAll').indeterminate && !q('#trAccept').disabled)
  await q('#trAccept').onclick()
  assert.deepEqual(decisions,[{scope:'task',decision:'accept',individual:false,
    selection:[{id:'A',name:'A.md',version:'v2',ids:['b']}]}])
})

test('按决策复核提示过期意见，跳转后分别恢复同篇不同决策、冲突和原话的展开状态',async t=>{
  const window=workbenchWindow()
  t.after(()=>window.close())
  const {setupTaskReview}=await import('../../web/taskreview.js')
  const q=s=>document.querySelector(s)
  const dialog=q('#taskReview'),mode=q('#trMode')
  dialog.showModal=()=>{dialog.open=true}
  dialog.close=()=>{dialog.open=false}
  const spec={group:'group',feature:'会议信息',requests:['调整日期和地点'],decision:'date',title:'日期'}
  const place={...spec,decision:'place',title:'地点',review:{expected:'地点一致',findings:'已核对地点'}}
  const a={id:'a',name:'A.md',version:'v1'}
  const data={scope:'task',unavailable:[],documents:[
    {...a,items:[{id:'1',spec},{id:'2',spec:place,conflict:true,before:'东',after:'西',current:'北'}]},
    {id:'b',name:'B.md',version:'v2',items:[{id:'3',spec:{...place,stale:true}}]},
  ]}
  const jump=t.mock.fn(async()=>{})
  setupTaskReview(async()=>data,async()=>true,null,jump)
  const open=()=>q('#taskPending').onclick()
  await open()
  mode.value='spec'
  mode.dispatchEvent(new Event('change'))
  assert.match(q('.tr-notes .tr-stale').textContent,/已变化，需重新复核/)
  const evidence=()=>[...document.querySelectorAll('.tr-evidence')]
  assert.equal(evidence()[1].querySelector('summary').textContent,'历史 AI 复核意见与 2 篇文档')
  assert.ok(evidence().every(row=>!row.open))
  q('#trToggleAll').click()
  assert.equal(q('#trToggleAll').getAttribute('aria-expanded'),'true')
  assert.ok(evidence().every(row=>row.open))
  q('#trToggleAll').click()
  assert.ok(!q('.tr-requests').open && evidence().every(row=>!row.open))
  q('.tr-feature').open=true
  const decisions=()=>[...document.querySelectorAll('.tr-decision')]
  const second=decisions()[1]
  second.open=true
  evidence()[1].querySelector('summary').click()
  const button=second.querySelector('.tr-file')
  button.closest('details').open=true
  q('.tr-change details').open=true
  q('#trAll').click()
  second.parentElement.querySelector('input').click()
  assert.ok(q('#trList input').indeterminate)
  assert.equal(q('#trRetry').textContent,'重新生成所选冲突（1）')
  q('.tr-body').scrollTop=97
  await button.onclick(new Event('click'))
  assert.deepEqual(jump.mock.calls[0].arguments[0],{...a,scope:'task',suggestionId:'2'})
  assert.equal(jump.mock.calls[0].arguments[1].mode,'spec')
  data.documents[0].items.push({id:'4',spec:place})
  await open()
  assert.equal(mode.value,'spec')
  assert.equal(q('.tr-body').scrollTop,97)
  assert.deepEqual(decisions().map(row=>row.open),[false,true])
  assert.deepEqual(evidence().map(row=>row.open),[false,true])
  assert.deepEqual([...document.querySelectorAll('.tr-file')].map(btn=>btn.closest('details').open),[false,true,false])
  assert.ok(!q('.tr-requests').open && q('.tr-change details').open)
  assert.equal(q('.tr-current').textContent,'当前内容\n北')
  assert.equal(q('#trCount').textContent,'已选 2 条')
  assert.ok(decisions()[1].parentElement.querySelector('input').indeterminate)
  await decisions()[1].querySelector('.tr-file').onclick(new Event('click'))
  data.scope='other'
  await open()
  assert.equal(mode.value,'path')
  assert.ok(q('#trAll').checked)
})

function styledWorkbench(t) {
  const window=workbenchWindow()
  t.after(()=>window.close())
  const style=document.createElement('style')
  style.textContent=readFileSync(new URL('../../web/styles.css',import.meta.url),'utf8')
  document.head.append(style)
}

test('评论面板按正文区定位和限高，给页签和换行的底栏留出空间', t => {
  styledWorkbench(t)
  const panel=document.getElementById('commentsPanel')
  const workbench=document.getElementById('workbench')
  assert.equal(panel.closest('#workbench'),workbench)
  assert.equal(getComputedStyle(workbench).position,'relative')
  const style=getComputedStyle(panel)
  assert.equal(style.position,'absolute')
  assert.match(style.maxHeight,/100%/)
  assert.equal(style.overflow,'auto')
})

test('正文和文件预览的表内大图给相邻说明留出空间，同时受手动列宽限制', t => {
  styledWorkbench(t)
  for (const parent of [document.getElementById('editor'),document.getElementById('fileReader')]) {
    parent.innerHTML='<span class="md-image"></span><div class="md-table-preview"><table><tr><td><span class="md-image"><img alt="图例"></span></td></tr></table></div>'
    const [inline,cell]=parent.querySelectorAll('.md-image')
    assert.equal(getComputedStyle(inline).maxWidth,'100%')
    assert.match(getComputedStyle(cell).maxWidth,/min\(14em,\s*50vw\)/)
    assert.equal(getComputedStyle(cell.querySelector('img')).maxWidth,'100%')
  }
})

test('底栏按评论和审阅计数占用后的剩余空间显示保存文字与字符数', t => {
  styledWorkbench(t)
  const status=document.querySelector('footer .file-status')
  assert(status.contains(document.getElementById('save')) && status.contains(document.getElementById('count')))
  assert.equal(getComputedStyle(status).containerType,'inline-size')
})

test('评论保存失败时，短窗允许列表先滚动，重试操作保留完整高度', t => {
  styledWorkbench(t)
  const retry=document.querySelector('#commentRetry')
  retry.hidden=false
  assert.equal(getComputedStyle(retry.parentElement).flexShrink,'0')
  assert.equal(getComputedStyle(document.getElementById('commentList')).overflow,'auto')
})

test('任务与文档路径分段单行显示，只在鼠标连续停留于同一个溢出名称时滚动', async t => {
  styledWorkbench(t)
  const {setupWorkspace}=await import('../../web/workspace.js')
  const prefix='华东区域年度经营分析与预算调整方案_终审归档版_'
  const documents=[prefix+'v17.md',prefix+'v18.markdown','读我.md'].map(name=>({name}))
  const directory='资料/第一组'
  const workspace=setupWorkspace({request:async()=>({directory,directoryKey:'dir',documents,bound:true})})
  workspace.show({folder:'春季面试',folderParent:'项目',directory,name:documents[0].name,folderBound:true})
  const q=selector=>document.querySelector(selector)
  await q('#filesButton').onclick({detail:1})
  const [a,b,short]=document.querySelectorAll('#fileList .file-name')
  for (const parent of ['#folderName','#filename','#documentDirectory']) {
    assert.equal(getComputedStyle(q(parent)).display,'flex')
    assert.equal(q(parent).querySelectorAll('.scroll-name').length,2)
  }
  for (const node of [a,b,short,q('.folder-parent'),q('#filename .file-name')]) {
    const style=getComputedStyle(node)
    assert.equal(style.whiteSpace,'nowrap')
    assert.equal(style.overflow,'hidden')
    assert.equal(style.textOverflow,'ellipsis')
  }

  // jsdom has no layout. Use the same widths as the 360 px browser sample.
  for (const [node,width] of [[a,323],[b,365],[short,220]]) {
    Object.defineProperties(node,{clientWidth:{value:220,writable:true},scrollWidth:{value:width}})
  }
  const media=new window.EventTarget()
  window.matchMedia=()=>media
  let resize, frame
  window.ResizeObserver=class {
    constructor(callback) { resize=callback }
    observe() {}
    disconnect() {}
  }
  t.mock.method(globalThis,'requestAnimationFrame',fn=>{ frame=fn; return 1 })
  t.mock.method(globalThis,'cancelAnimationFrame',()=>{ frame=null })
  t.mock.method(performance,'now',()=>0)
  t.mock.timers.enable({apis:['setTimeout']})
  const tick=ms=>t.mock.timers.tick(ms)
  const pointer=(node,type='pointerover',pointerType='mouse')=>{
    node.dispatchEvent(Object.assign(new MouseEvent(type,{bubbles:true}),{pointerType}))
  }
  await import('../../web/names.js')
  pointer(a)
  tick(450)
  pointer(a,'pointerout')
  tick(800)
  assert(!frame)
  pointer(short)
  tick(800)
  assert(!frame)
  pointer(a)
  tick(599)
  assert(!frame)
  tick(1)
  frame(500)
  assert.equal(a.scrollLeft,24)
  assert.equal(getComputedStyle(a).textOverflow,'clip')
  pointer(a,'pointerout')
  pointer(b)
  tick(599)
  assert(!frame)
  assert.deepEqual([a.scrollLeft,b.scrollLeft],[0,0])
  tick(1)
  frame(4000)
  assert.equal(b.scrollLeft,145)
  b.clientWidth=400
  resize()
  assert.equal(b.scrollLeft,0)
  assert(!frame)
  pointer(a)
  tick(300)
  a.clientWidth=400
  resize()
  tick(600)
  assert(!frame)
  a.clientWidth=220
  pointer(a,'pointerover','touch')
  tick(800)
  assert(!frame)
  pointer(a)
  tick(600)
  frame(3000)
  assert.equal(a.scrollLeft,103)
  a.textContent='新的名称.md'
  await Promise.resolve()
  assert.equal(a.scrollLeft,0)
  media.matches=true
  b.clientWidth=220
  pointer(b)
  tick(700)
  assert(!frame)
})
