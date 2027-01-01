import {tableCommentRange} from './tables.js'

// One in-memory draft per open document. Both editors write to the same
// item. Only the explicit send controls can submit a batch to Codex.
export function createChatMarks(parent, api, jump) {
  const byId = id => document.getElementById(id)
  const bubble = byId('draftBubble'), pins = byId('draftPins'), input = byId('draftNote')
  const toggle = byId('commentsToggle'), panel = byId('commentsPanel'), list = byId('commentList')
  const main = byId('commentMain'), side = byId('commentSide'), sides = byId('commentSides')
  const check = byId('commentCheck'), retry = byId('commentRetry'), message = byId('commentMessage')
  const restore = byId('commentRestore'), latest = byId('commentLatest'), merge = byId('commentMerge')
  const conflict = byId('commentConflict'), other = byId('commentOther'), source = byId('commentSource')
  // WebKit can focus the nearest focusable ancestor on button press. Keep
  // that focus inside the panel until click, without adding a Tab stop.
  panel.tabIndex=-1
  const key = 'forma-chat-mark'
  let panelVersion=0, focusFrame
  let marks = [], active, docId, current, view, revision = 0, pending, busy = false
  let dirty = false, writing, timer, failure = '', feedback = '', blocked = false
  let dismissSaveNotice, interruptedSend
  let baseline = new Map(), newer

  function rangeFor(view, m) {
    if (m.orphan || m.to > view.state.doc.length) return
    if (m.range?.startContainer.isConnected && m.range.endContainer.isConnected &&
        !m.range.collapsed && view.contentDOM.contains(m.range.commonAncestorContainer)) return m.range
    const {from, to} = view.viewport
    if (m.to <= from || m.from >= to) return
    const cell = tableCommentRange(view,m.from,m.to)
    if (cell !== undefined) {
      m.range = cell
      return cell
    }
    const a = view.domAtPos(Math.max(m.from, from), 1), b = view.domAtPos(Math.min(m.to,to), -1)
    const r = document.createRange()
    r.setStart(a.node,a.offset)
    r.setEnd(b.node,b.offset)
    return r
  }

  const measure = {
    read(view) {
      if (parent.hidden || !marks.length) return []
      const bounds = parent.getBoundingClientRect()
      const ranges = [], rows = []
      for (const m of marks) {
        const range = rangeFor(view,m)
        if (!range) continue
        ranges.push(range)
        const rects = Array.from(range.getClientRects()).filter(r =>
          r.width && r.height && r.top >= bounds.top && r.bottom <= bounds.bottom &&
          r.left < bounds.right && r.right > bounds.left)
        if (!rects.length) continue
        const first = rects[0], last = rects.at(-1)
        if (m !== active) {
          const width = m.pin.offsetWidth || 20
          const lineEnd = view.coordsAtPos(view.state.doc.lineAt(m.to).to,-1)
          const textAfter = lineEnd && (lineEnd.top > last.top+5 || lineEnd.right > last.right+3)
          const edge = bounds.right - width - 2
          let x = textAfter ? edge : Math.min(edge,last.right+4)
          let y = last.top + (last.height-20)/2
          while (rows.some(r=>!r.card && Math.abs(r.x-x)<width+2 && Math.abs(r.y-y)<21)) {
            if (x + width+4 <= edge) x += width+4
            else y += 23
          }
          if (y+20 <= bounds.bottom) rows.push({el:m.pin,x,y})
          continue
        }
        const w = bubble.offsetWidth, h = bubble.offsetHeight
        const above = last.bottom+h+10 > bounds.bottom && first.top-h-10 >= bounds.top
        const anchor = above ? first : last
        const center = (anchor.left+anchor.right)/2
        const x = Math.max(bounds.left+8,Math.min(center-w/2,bounds.right-w-8))
        const y = above ? first.top-h-9 : Math.min(last.bottom+9,bounds.bottom-h-4)
        const tip = Math.max(14, Math.min(center-x,w-14))
        rows.push({el:bubble,x,y,tip,above,card:true})
      }
      return {rows,ranges}
    },
    write(result) {
      if (!result.rows || !marks.length) { pins.hidden = true; bubble.hidden = true; window.CSS?.highlights?.delete(key); return }
      const {rows,ranges} = result
      if (window.CSS?.highlights && window.Highlight) CSS.highlights.set(key,new Highlight(...ranges))
      pins.hidden = false
      for (const m of marks) m.pin.hidden = !rows.some(r=>r.el===m.pin)
      bubble.style.visibility = 'hidden'
      for (const {el,x,y,tip,above,card} of rows) {
        el.style.left = x+'px'
        el.style.top = y+'px'
        if (card) {
          bubble.hidden = false
          bubble.style.setProperty('--tip',tip+'px')
          bubble.classList.toggle('above',above)
          bubble.style.visibility = ''
        }
      }
    }
  }
  function schedule(editor = view) {
    if (marks.length) editor.requestMeasure(measure)
  }

  function render() {
    const locked = !!(pending || busy || blocked)
    byId('draftTools').querySelector('button').disabled = locked
    toggle.hidden = !docId
    byId('commentCount').textContent = String(marks.length)
    toggle.classList.toggle('marked', !!marks.length)
    const warning = !!(failure || pending || newer)
    const status = newer ? '待合并' : failure ? '未保存' : dirty || writing ? '保存中…' : pending ? '待核对' : marks.length ? '已暂存' : ''
    const title = ['本篇评论',marks.length+' 条',status].filter(Boolean).join('，')
    if (toggle.title!==title) {
      toggle.title=title
      toggle.setAttribute('aria-label',title)
    }
    toggle.classList.toggle('warning',warning)
    for (const label of [byId('draftStatus'),byId('commentsStatus')]) {
      if (label.textContent!==status) label.textContent=status
      label.classList.toggle('warning',warning)
    }
    input.readOnly = byId('draftDelete').disabled = locked
    for (const m of marks) {
      m.field.readOnly = m.remove.disabled = locked
      m.link.disabled = !!m.orphan
    }
    main.hidden = side.hidden = !!(pending || newer) || !marks.length
    main.disabled = side.disabled = locked || !current || !!failure
    check.hidden = restore.hidden = !pending
    check.disabled = busy || !current
    restore.disabled = busy
    const canRetry = !newer && failure && dirty
    if (!canRetry && document.activeElement===retry) byId('commentsClose').focus({preventScroll:true})
    retry.hidden = !canRetry
    conflict.hidden = latest.hidden = !newer
    merge.hidden = !newer || !!newer.pending
    latest.disabled = merge.disabled = busy || !!writing
    const hint = pending ? '尚未确认'+pending+'是否收到。请核对发送状态，不会自动重发。' :
      newer?.pending ? '新版正在核对投递。请先复制要保留的草稿，再载入新版。' :
      newer ? '对照新版编辑本页草稿后合并。保留两边新增和本页改过的建议。新版已移除的评论不会恢复，本页删除请合并后重做。' :
      !marks.length ? '在正文中选中文字，点击「添加评论」。' :
      !sides.hidden ? '选择接收本篇评论的侧聊' :
      !current ? '请先确认本文已关联并连接到 Codex 会话。' : '侧聊只讨论。请把选定的方案转交主聊送审。'
    const msg = failure || feedback || hint
    message.classList.toggle('warning',warning)
    if (message.textContent !== msg) message.textContent = msg
    message.hidden = !msg
    if (active) schedule()
  }

  // A pin and its bubble are measured on the next frame. A new click or
  // keyboard focus before then takes precedence over either focus return.
  function focusAfterMeasure(target) {
    cancelAnimationFrame(focusFrame)
    focusFrame=requestAnimationFrame(()=>{
      if (!target.closest('[hidden]')) target.focus({preventScroll:true})
    })
  }
  function collapse(focus = false) {
    if (!active) return
    const m = active
    active = null
    bubble.hidden = true
    schedule()
    if (focus) focusAfterMeasure(m.pin)
  }
  function showPanel(show) {
    if (show) panelVersion++
    panel.hidden = !show
    toggle.setAttribute('aria-expanded',String(show))
    if (show) { collapse(); render() }
    else sides.hidden = true
  }
  function hide() { collapse(); showPanel(false) }
  function expand(m, locate = false) {
    if (m.orphan) return
    showPanel(false)
    if (locate) jump(m.from)
    active = m
    bubble.hidden = false
    bubble.style.visibility = 'hidden'
    byId('draftLabel').textContent = '评论 '+m.pin.textContent
    input.value = m.note
    render()
    focusAfterMeasure(input)
  }
  function resetMarks() {
    active = null
    marks = []
    list.replaceChildren()
    pins.replaceChildren()
    input.value = ''
    bubble.hidden = true
    window.CSS?.highlights?.delete(key)
  }
  function clear() {
    clearTimeout(timer)
    hide()
    resetMarks()
    docId = current = pending = writing = null
    revision = 0
    failure = feedback = ''
    dismissSaveNotice = interruptedSend = null
    dirty = busy = blocked = false
    baseline.clear()
    newer = null
    other.replaceChildren()
  }

  // Relocate only an exact, unique quote after a full document replacement.
  // An ambiguous quote stays editable in the list with its original excerpt.
  function anchor(m, doc) {
    if (m.detached) m.orphan=true
    else if (m.to > doc.length || doc.sliceString(m.from,m.to)!==m.source) {
      const text=doc.toString(), start=text.indexOf(m.source)
      m.orphan=start<0 || text.indexOf(m.source,start+1)>=0
      if (!m.orphan) {
        m.from=start
        m.to=start+m.source.length
      }
    } else m.orphan=false
    m.range=null
    m.link.disabled=m.orphan
    m.hint.hidden=!m.orphan
    if (m.orphan && active===m) collapse()
  }
  function relocate(editor) {
    for (const m of marks) anchor(m,editor.state.doc)
    schedule(editor)
  }
  function renumber() {
    marks.forEach((m,i)=>{
      const n=String(i+1)
      m.number.textContent = m.pin.textContent = n
      m.pin.setAttribute('aria-label','查看评论 '+n)
      m.field.setAttribute('aria-label','评论 '+n+' 的建议')
      m.remove.setAttribute('aria-label','删除评论 '+n)
    })
  }
  function change(m,note) {
    m.note=note
    if (m.field.value!==note) m.field.value=note
    if (m===active && input.value!==note) input.value=note
    m.pin.classList.toggle('commented',!!note.trim())
    modified()
  }
  function remove(m) {
    if (pending || busy || blocked || !marks.includes(m)) return
    if (m===active) collapse()
    m.pin.remove()
    m.row.remove()
    marks=marks.filter(x=>x!==m)
    renumber()
    if (!marks.length) window.CSS?.highlights?.delete(key)
    else schedule()
    modified(true)
  }
  function attach(data) {
    const row=document.createElement('article')
    row.innerHTML='<div><button class="comment-quote" type="button" title="定位到原文"><b></b><span></span></button>'+
      '<button class="comment-remove" type="button">删除</button></div><small hidden>原文已变化，保留选文</small>'+
      '<textarea rows="2" maxlength="2000" name="commentNote" autocomplete="off" placeholder="补充建议（可选）…"></textarea>'
    const pin=document.createElement('button')
    const m={...data,row,pin,number:row.querySelector('b'),link:row.querySelector('.comment-quote'),
      hint:row.querySelector('small'),field:row.querySelector('textarea'),remove:row.querySelector('.comment-remove')}
    row.querySelector('span').textContent=data.text
    m.field.value=m.note
    m.field.oninput=()=>change(m,m.field.value)
    m.link.onclick=()=>expand(m,true)
    m.remove.onclick=()=>remove(m)
    pin.type='button'
    pin.hidden=true
    pin.classList.toggle('commented',!!m.note.trim())
    pin.onclick=()=>expand(m)
    marks.push(m)
    pins.append(pin)
    list.append(row)
    return m
  }

  const snapshot=()=>marks.map(({id,from,to,source,text,note,detached})=>
    ({id,from,to,source,text,note,...(detached && {detached:true})}))
  function saved(data) {
    revision=data.revision
    baseline=new Map(data.items.map(item=>[item.id,item]))
    dismissSaveNotice?.()
    dismissSaveNotice=null
    if (interruptedSend && !dirty && !newer && !data.pending && data.items.length) {
      feedback='评论已暂存，尚未发送。请再次点击「'+interruptedSend.textContent+'」。'
    }
    if (!dirty || newer || data.pending) interruptedSend=null
    failure=''
  }
  function load(data,items=data.items) {
    clearTimeout(timer)
    resetMarks()
    saved(data)
    dirty=false
    pending=data.pending
    newer=null
    other.replaceChildren()
    sides.hidden=true
    for (const item of items) attach(item)
    renumber()
    relocate(view)
    render()
  }
  function reconcile(data) {
    if (!data?.items || data.revision<=(newer?.revision ?? revision)) return
    // A lost response can leave the exact local batch saved on disk.
    if (!data.pending && data.items.length===marks.length && data.items.every((item,i)=>
        ['id','note','text','source','from','to','detached'].every(k=>item[k]===marks[i][k]))) {
      dirty=false
      saved(data)
      newer=null
      other.replaceChildren()
      return
    }
    clearTimeout(timer)
    newer=data
    interruptedSend=null
    feedback=failure=''
    sides.hidden=true
    other.replaceChildren(...data.items.map(({text,note},i)=>{
      const row=document.createElement('p')
      row.textContent=(i+1)+'. '+text+'\n'+(note || '未填写建议')
      return row
    }))
    if (!data.items.length) other.textContent='新版已没有暂存评论。'
    other.scrollTop=0
  }
  latest.onclick=()=>{
    if (!newer || !confirm('载入新版会放弃本页未保存的评论。确定继续？')) return
    feedback=''
    load(newer)
    byId('commentsClose').focus()
  }
  merge.onclick=()=>{
    if (!newer || newer.pending) return
    const local=new Map(snapshot().map(m=>[m.id,m]))
    // Start with the latest batch. An old ID missing from it may already
    // have been sent. Only append items first created in this window.
    const items=newer.items.map(item=>{
      const mine=local.get(item.id)
      local.delete(item.id)
      if (!mine) return item
      // A newer note cannot make a deleted, repeated quote safe to locate.
      const note=mine.note!==baseline.get(item.id)?.note ? mine.note : item.note
      return {...item,note,...(mine.detached && {detached:true})}
    })
    let removed=false
    for (const item of local.values()) {
      if (!baseline.has(item.id)) items.push(item)
      else if (item.note!==baseline.get(item.id).note) removed=true
    }
    if (items.length>200) {
      feedback='合并后超过 200 条。请先删除部分本页新增评论。'
      return render()
    }
    if (removed && !confirm('你改过的部分评论已在新版删除或送出。合并将舍弃这些改动，请先复制要保留的内容。确定继续？')) return
    load(newer,items)
    modified(true)
    byId('commentsClose').focus()
  }
  function modified(now=false) {
    dirty=true
    feedback=''
    sides.hidden=true
    clearTimeout(timer)
    if (!newer) {
      if (now) void persist()
      else timer=setTimeout(persist,250)
    }
    render()
  }
  async function persist() {
    clearTimeout(timer)
    if (writing) return writing
    if (newer) return false
    if (!dirty) return true
    const id=docId
    const run=async()=>{
      while (dirty && docId===id) {
        const items=snapshot()
        dirty=false
        try {
          const result=await api.request('commentsave',{revision,items},id)
          if (id!==docId) return false
          saved(result)
        } catch (error) {
          if (id===docId) {
            dirty=true
            failure=error.message
            if (error.status===409) {
              try {
                const data=await api.request('commentread',{},id)
                if (id!==docId) return false
                reconcile(data)
              } catch { /* A later poll can still surface the competing draft. */ }
            }
            if (id!==docId) return false
            if (!dirty) return true
            dismissSaveNotice=api.inform(newer ? '其他窗口已修改评论。请打开评论面板核对。' : '评论未保存。'+error.message,{warning:true})
          }
          return false
        }
      }
      return true
    }
    writing=run().finally(()=>{ if (id===docId) { writing=null; render() } })
    return writing
  }

  // Keep a keyboard location while the triggering button is disabled.
  // Moving elsewhere or reopening the panel abandons this focus return.
  function beginAction(button) {
    const version=panelVersion
    if (document.activeElement===button || sides.contains(document.activeElement)) {
      message.tabIndex=-1
      message.focus({preventScroll:true})
    }
    busy=true
    sides.hidden=true
    render()
    return version
  }
  function finishAction(version,button) {
    busy=false
    render()
    if (panel.hidden || version!==panelVersion || document.activeElement!==message) return
    const next=!sides.hidden ? sides.firstElementChild : !retry.hidden ? retry :
      !button.disabled && !button.hidden ? button : !check.hidden && !check.disabled ? check : byId('commentsClose')
    next.focus()
  }

  async function deliver(target,sideId) {
    if (busy || newer || !current || !marks.length || !!pending!==(target==='check')) return
    const id=docId, currentId=current
    feedback=''
    const button=target==='side' ? side : target==='check' ? check : main
    const version=beginAction(button)
    try {
      const ready=await persist()
      if (id!==docId || currentId!==current) return
      if (!ready || dirty) {
        if (failure && target!=='check') interruptedSend=target==='side' ? side : main
        return
      }
      if (target!=='check' && !await api.save()) {
        feedback='请先保存正文，再发送评论。'
        return
      }
      const params={revision,currentId}
      if (target==='side' && !sideId) {
        feedback='查找侧聊…'
        render()
        const result=await api.request('commenttargets',params,id)
        if (id!==docId || current!==currentId) return
        if (result.sides.length>1) {
          feedback=''
          if (panel.hidden || version!==panelVersion) return
          sides.replaceChildren()
          for (const choice of result.sides) {
            const button=document.createElement('button')
            const label=document.createElement('span')
            label.className='scroll-name'
            label.textContent=label.title=choice.title
            button.append(label)
            button.onclick=()=>{ if (current===currentId) void deliver('side',choice.id) }
            sides.append(button)
          }
          sides.hidden=false
          return
        }
        if (result.sides.length) sideId=result.sides[0].id
        else params.createSide=true
      }
      const oldTarget=pending || (target==='side'?'侧聊':'主聊')
      if (sideId) params.sideId=sideId
      if (target!=='check' && api.waitForSidebar) params.waitForSidebar=true
      feedback=target==='check' ? '核对中…' :
        target==='side' ? '正在打开侧聊，就绪后自动发送…' :
        params.waitForSidebar ? '正在连接绑定会话，侧栏就绪后自动发送…' : '正在发送…'
      render()
      const result=await api.request(target==='check'?'commentstatus':'commentsend',{...params,target},id)
      if (id!==docId) return
      feedback=result.error || ''
      load(result)
      if (!result.pending && !result.items.length) {
        if (version===panelVersion) {
          const inside=panel.contains(document.activeElement)
          showPanel(false)
          if (inside) toggle.focus({preventScroll:true})
        }
        api.inform('评论已提交到'+oldTarget+'。'+(oldTarget==='侧聊' ? '请把选定的方案转交主聊送审。' : ''))
      }
    } catch (error) {
      if (id===docId) feedback=error.message
    } finally {
      if (id===docId) finishAction(version,button)
    }
  }

  input.oninput=()=>{ if (active) change(active,input.value) }
  bubble.onkeydown=e=>{
    if (e.isComposing || e.keyCode===229) return
    if (e.key==='Escape' || e.key==='Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      collapse(true)
      void persist()
    }
  }
  for (const button of [byId('draftDone'),byId('draftCollapse')]) button.onclick=()=>{
    collapse(true)
    void persist()
  }
  byId('draftDelete').onclick=()=>remove(active)
  toggle.onclick=()=>{ showPanel(panel.hidden); if (!panel.hidden) byId('commentsClose').focus({preventScroll:true}) }
  byId('commentsClose').onclick=()=>{ showPanel(false); toggle.focus() }
  panel.onkeydown=e=>{
    if (e.key!=='Escape' || e.isComposing || e.keyCode===229) return
    e.preventDefault()
    byId('commentsClose').click()
  }
  main.onclick=()=>deliver('main')
  side.onclick=()=>deliver('side')
  check.onclick=()=>deliver('check')
  restore.onclick=async()=>{
    if (busy || !pending || !confirm('恢复为草稿不会撤回已投递的评论。'+pending+'可能已经收到，重新发送可能造成重复。确认恢复？')) return
    const id=docId
    feedback='正在恢复…'
    const version=beginAction(restore)
    try {
      const result=await api.request('commentrestore',{revision,confirm:true},id)
      if (id!==docId) return
      feedback=result.pending ? '仍在核对投递，请稍后重试。' : result.items.length ?
        '已恢复为草稿。再次发送前，请核对原会话是否已收到。' : '已确认原会话收到评论，无需恢复。'
      load(result)
    } catch (error) {
      if (id===docId) feedback=error.message
    } finally {
      if (id===docId) finishAction(version,restore)
    }
  }
  retry.onclick=()=>persist()
  function outside(e) {
    cancelAnimationFrame(focusFrame)
    if (active && !bubble.contains(e.target) && !pins.contains(e.target)) collapse()
    if (!panel.hidden && !panel.contains(e.target) && !toggle.contains(e.target)) showPanel(false)
  }
  document.addEventListener('pointerdown',outside)
  document.addEventListener('focusin',outside)

  return {
    get open() { return !!active || !panel.hidden },
    get pending() { return !!(pending || busy || blocked) },
    get unsaved() { return !!(dirty || writing) },
    async flush() { return !busy && await persist() && !dirty },
    sync(editor,id,data,currentId,sourceName) {
      if (docId!==id) { clear(); docId=id }
      view=editor
      source.hidden=!sourceName
      if (source.textContent!==(sourceName || '')) source.textContent=source.title=sourceName || ''
      if (current!==currentId) { current=currentId; sides.hidden=true; feedback=''; interruptedSend=null }
      if (data?.error && !dirty && !writing) { failure=data.error; blocked=true }
      if (dirty && !writing && !busy) reconcile(data)
      if (data?.items && !dirty && !writing && !busy && (data.revision>revision || blocked)) {
        blocked=false
        feedback=''
        load(data)
      }
      render()
    },
    schedule,clear,hide,relocate,
    map({changes,state,startState}) {
      let shifted=false, previous
      for (const m of marks) {
        const old=m.from
        if (!m.orphan) {
          const from=changes.mapPos(m.from,1), to=changes.mapPos(m.to,-1)
          if (from<to && state.sliceDoc(from,to)===m.source) { m.from=from; m.to=to }
          else {
            // Deleting one of two identical quotes makes the other unique.
            // Do not silently move a comment to that unrelated occurrence.
            previous ??= startState.doc.toString()
            if (previous.indexOf(m.source)!==previous.lastIndexOf(m.source)) {
              m.detached=true
              shifted=true
            }
          }
        }
        anchor(m,state.doc)
        if (old!==m.from) shifted=true
      }
      if (shifted && !pending && !busy && !blocked) modified()
    },
    add(editor,text,from,to,range) {
      if (this.pending || !docId) return
      const source=editor.state.sliceDoc(from,to)
      if (!source || text.length>65536 || source.length>65536 || marks.length>=200) {
        api.inform('选文过长或评论过多，请缩短选文或先处理已有评论。',{warning:true})
        return
      }
      const m=attach({id:window.crypto.randomUUID(),text,from,to,source,note:'',range:range?.cloneRange()})
      renumber()
      expand(m)
      modified(true)
    }
  }
}
