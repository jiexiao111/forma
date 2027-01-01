import {diffParts} from './reviewdiff.js'

const el=id=>document.getElementById(id)
function node(tag,text,cls) {
  const n=document.createElement(tag)
  if (text!==undefined) n.textContent=text
  if (cls) n.className=cls
  return n
}

// Preserve the submitted wording, including line breaks, as plain text.
function facts(parent,entries) {
  const dl=node('dl',undefined,'tr-facts')
  for (const [label,text,cls] of entries) {
    if (!text) continue
    const field=node('div',undefined,cls)
    const value=node('dd',text)
    value.translate=false
    field.append(node('dt',label),value)
    dl.append(field)
  }
  if (dl.childElementCount) parent.append(dl)
}

function decisionDetails(parent,group,fileCount) {
  const {choice,change,limit,evidence,review,index,contribution}=group[0].spec
  const stale=group.some(item=>item.spec.stale)
  const entry=!stale && index?.summary ? index : null
  const work=!stale && review && !review.open && evidence && contribution?.summary && contribution.evidence ? contribution : null
  const notes=node('div',undefined,'tr-notes')
  const questions=[['约定有变',change,'tr-open'],['AI 的选择',choice],['需要你判断',review?.open,'tr-question'],
    ['尚未验证',review?.gap,'tr-open']]
  if (entry) questions.push(['关键决策','本项全部接受后记入索引（'+entry.status+'）\n'+entry.summary])
  if (stale) notes.append(node('p','建议已变化，需重新复核'+
    (index ? '。分次接受时，只有原建议全部按送审稿接受才会记入索引。' : ''),'tr-stale'))
  else facts(notes,questions)
  if (!review) notes.append(node('p','没有独立复核记录','tr-missing'))
  if (notes.childElementCount) parent.append(notes)

  const details=node('details',undefined,'tr-evidence')
  const label=review ? (stale?'历史 AI 复核意见与 ':'AI 复核意见与 ') : '查看 '
  details.append(node('summary',label+fileCount+' 篇文档'))
  if (review) details.append(node('p','复核意见由送审方提供','tr-review-title'))
  facts(details,[...(stale ? questions : []),['实现限制',limit],['预期行为',review?.expected],
    ['复核发现',review?.findings],['验证依据',evidence],['决策出处',entry?.source],
    ['技术贡献',work?.summary],['验证出处',work?.evidence]])
  parent.append(details)
  return details
}

// Experience feedback belongs to the pending feature. It never changes the
// selection or submits an edit, and a user can continue without answering.
function experience(group,expanded,drafts,save,cancel) {
  const spec=group[0].spec
  const stale=group.some(s=>s.spec.casesStale || s.spec.stale)
  const section=node('details',undefined,'tr-cases')
  section.dataset.key='cases:'+spec.group
  section.open=expanded ? expanded.has(section.dataset.key) : !stale && !spec.feedback?.every(Boolean)
  const heading=node('summary')
  const list=node('ol')
  section.append(heading,list)
  let answers=spec.feedback ?? spec.cases.map(()=>null)
  const refresh=[]
  const label=()=>{
    const pending=answers.filter(a=>!a).length
    const adjust=answers.filter(a=>a?.result==='adjust').length
    heading.textContent=stale ? '历史体验用例 · 建议已变化' :
      '体验用例 · '+answers.length+' 条'+(adjust ? '，'+adjust+' 条需要调整' : pending ? '（可跳过）' : '，已记录反馈')
  }
  label()
  for (const [index,{action,expected}] of spec.cases.entries()) {
    const item=node('li')
    item.append(node('p',action,'tr-step'))
    const result=node('p',undefined,'tr-expected')
    result.append(node('span','预期'),document.createTextNode(expected))
    item.append(result)
    list.append(item)
    if (stale) continue
    const draft=spec.group+':'+index
    const actions=node('div',undefined,'tr-responses')
    const editor=node('div',undefined,'tr-edit-feedback')
    const note=node('textarea')
    note.dataset.draft=draft
    note.rows=2
    note.maxLength=500
    note.placeholder='哪里和预期不同？（选填，最多 500 字）'
    note.setAttribute('aria-label','第 '+(index+1)+' 条体验的调整说明')
    editor.append(note)
    editor.hidden=true
    function button(parent,title,handle) {
      const btn=node('button',title)
      btn.type='button'
      btn.onclick=handle
      parent.append(btn)
      return btn
    }
    const comment=node('p',undefined,'tr-comment')
    const controls=new Map()
    function display() {
      const answer=answers[index]
      for (const [value,btn] of controls) btn.setAttribute('aria-pressed',String(answer?.result===value))
      comment.textContent=answer?.note || ''
      comment.hidden=!comment.textContent || !editor.hidden
    }
    actions.setAttribute('role','group')
    actions.setAttribute('aria-label','第 '+(index+1)+' 条体验反馈')
    async function record(value) {
      const message=value==='adjust' ? note.value.trim() : ''
      const answer={result:value,...(message ? {note:message} : {})}
      const updated=await save(index,answer)
      const active=document.activeElement===el('trStatus') && section.closest('dialog[open]') &&
        !section.closest('details:not([open])')
      if (!updated) {
        if (value==='adjust') Object.assign(drafts.get(draft),{text:note.value,failed:true})
        if (active) (value==='adjust' ? note : controls.get(value)).focus()
        return
      }
      drafts.delete(draft)
      answers=updated
      editor.hidden=true
      actions.hidden=false
      for (const display of refresh) display()
      label()
      if (active) controls.get(value).focus({preventScroll:true})
    }
    controls.set('ok',button(actions,'符合预期',()=>record('ok')))
    function startEdit() {
      actions.hidden=true
      editor.hidden=false
      comment.hidden=true
      const initial=answers[index]?.note || ''
      if (!drafts.has(draft)) drafts.set(draft,{initial,text:initial})
      note.value=drafts.get(draft).text
    }
    note.oninput=()=>{ drafts.get(draft).text=note.value }
    controls.set('adjust',button(actions,'需要调整',()=>{
      startEdit()
      note.focus()
    }))
    controls.set('skip',button(actions,'跳过',()=>record('skip')))
    button(editor,'保存反馈',()=>record('adjust'))
    button(editor,'取消',()=>{
      drafts.delete(draft)
      cancel(draft)
      editor.hidden=true
      actions.hidden=false
      display()
      controls.get('adjust').focus()
    })
    item.append(actions,editor,comment)
    refresh.push(display)
    display()
    if (drafts.has(draft)) {
      startEdit()
      section.open=true
    }
  }
  if (!stale) section.append(node('p','反馈随待审稿保存。需要调整时，请在原会话让 AI 读取反馈。','tr-hint'))
  return section
}

// Keep both sides copyable verbatim. Suggestion boundaries and decisions are
// independent of the smaller spans marked here for reading.
export function showDiff(original,proposed,before='',after='') {
  const left=document.createDocumentFragment(), right=document.createDocumentFragment()
  for (const {type,text} of diffParts(before,after)) {
    if (type==='equal') { left.append(text); right.append(text) }
    else if (type==='delete') left.append(node('del',text))
    else right.append(node('ins',text))
  }
  original.replaceChildren(before ? left : '（空白）')
  proposed.replaceChildren(after ? right : '（删除原文）')
}

export function setupTaskReview(request,ready,submit,openDocument,restore) {
  const dialog=el('taskReview'),list=el('trList'),mode=el('trMode'),status=el('trStatus')
  const all=el('trAll'),accept=el('trAccept'),reject=el('trReject')
  const toggleAll=el('trToggleAll')
  const retry=el('trRetry'),latest=el('trLatest'),tools=el('trTools')
  let items=[]
  function targets(one) {
    const ids=new Set(items.filter(s=>s.conflict && (one?s.id===one:!picked.size || picked.has(s.id)))
      .map(s=>s.latestId||s.id))
    return items.filter(s=>ids.has(s.id))
  }
  let data,lastScope,loading,busy=false,checks=[]
  const picked=new Set()
  // Keep unsaved text while regrouping in this dialog, never across tasks.
  const drafts=new Map()
  const scroller=list.parentElement
  let feedbackNotice
  function report(text,warning=false,draft) {
    feedbackNotice=draft
    status.classList.toggle('warning',warning)
    status.textContent=text
  }
  // Disabled buttons lose focus. Park it on the progress message until the
  // action finishes or the user moves to another part of the dialog.
  function progress(text) {
    report(text)
    status.tabIndex=-1
    status.focus({preventScroll:true})
    update()
  }
  function cancelFeedback(draft) {
    if (feedbackNotice===draft) report('')
  }
  let jumping=false,savingFeedback=false
  function unsavedDraft() {
    for (const [key,edit] of drafts) if (edit.failed || edit.text!==edit.initial) return key
  }
  // A jump replaces the whole web view in Files. Resolve notes here, before
  // navigation or a decision can invalidate their original submission.
  function feedbackWarning() {
    if (savingFeedback) return '正在保存体验反馈，请稍后重试。'
    const key=unsavedDraft()
    if (!key) return ''
    if (mode.value!=='spec') {
      mode.value='spec'
      render()
    }
    const note=[...list.querySelectorAll('textarea')].find(field=>field.dataset.draft===key)
    for (let row=note.closest('details');row;row=row.parentElement.closest('details')) row.open=true
    const message='调整说明尚未保存。请点「保存反馈」，或点「取消」放弃本次编辑。'
    report(message,true,key)
    note.focus()
    return message
  }
  dialog.addEventListener('cancel',event=>{ if (jumping || feedbackWarning()) event.preventDefault() })
  async function jump(item,button) {
    if (busy || !data || feedbackWarning()) return
    const doc=data.documents.find(doc=>doc.id===item.documentId)
    const panel={scope:data.scope,mode:mode.value,picked:[...picked],scroll:scroller.scrollTop,
      expanded:[...list.querySelectorAll('details[open]')].map(row=>row.dataset.key)}
    jumping=busy=true
    progress('正在打开 '+doc.name+'…')
    try {
      const enter=await openDocument({id:doc.id,name:doc.name,version:doc.version,
        scope:data.scope,suggestionId:item.id},panel)
      restore=panel
      dialog.close()
      enter?.()
    } catch (error) {
      report(error.message,true)
    } finally {
      jumping=busy=false
      update()
      if (dialog.open && document.activeElement===status && !button.closest('details:not([open]) > :not(summary)')) {
        button.focus({preventScroll:true})
      }
    }
  }
  // Include the request history and decision details, never separate conflict actions.
  const rows=':is(.tr-line > details,.tr-requests,.tr-evidence,.tr-cases)'
  function fullyOpen() {
    return !!items.length && !list.querySelector(rows+':not([open])')
  }
  function syncExpansion() {
    const open=fullyOpen()
    toggleAll.setAttribute('aria-expanded',String(open))
    toggleAll.querySelector('span').textContent=open?'全部折叠':'全部展开'
  }
  toggleAll.onclick=()=>{
    const open=!fullyOpen()
    for (const row of list.querySelectorAll(rows)) row.open=open
    list.parentElement.scrollTop=0
    syncExpansion()
  }
  list.addEventListener('toggle',event=>{
    // Bulk changes already updated the button before the toggle events arrive.
    if (event.target.matches(rows) && event.target.open!==(toggleAll.getAttribute('aria-expanded')==='true')) syncExpansion()
  },true)
  function update() {
    el('trClose').disabled=jumping || savingFeedback
    for (const [box,ids] of checks) {
      const count=ids.filter(id=>picked.has(id)).length
      box.disabled=busy || !ids.length
      box.checked=!!count && count===ids.length
      box.indeterminate=count>0 && count<ids.length
    }
    el('trCount').textContent='已选 '+picked.size+' 条'
    accept.disabled=reject.disabled=busy || !picked.size
    const groups=targets()
    const overlaps=groups.filter(s=>s.olderIds)
    tools.hidden=!items.some(s=>s.conflict)
    latest.hidden=!items.some(s=>s.olderIds)
    latest.disabled=busy || !overlaps.length
    latest.textContent='保留最新建议（'+overlaps.length+' 组）'
    retry.textContent=(picked.size?'重新生成所选冲突':'重新生成全部冲突')+'（'+groups.length+'）'
    retry.disabled=busy || !groups.length
    for (const btn of list.querySelectorAll('button,textarea')) btn.disabled=busy
    mode.disabled=el('trRefresh').disabled=busy
    toggleAll.disabled=busy || !items.length
  }
  async function saveFeedback(group,index,answer) {
    if (busy || !data) return
    busy=savingFeedback=true
    progress('正在保存体验反馈…')
    try {
      const {feedback}=await request('taskfeedback',{scope:data.scope,group:group[0].spec.group,index,...answer})
      for (const item of group) item.spec.feedback=feedback
      report(answer.result==='adjust' ? '反馈已保存。请保留待审稿，在原会话让 AI 读取反馈并调整。' :
        '体验反馈已保存，待审建议不变。')
      return feedback
    } catch (error) {
      report('反馈未保存。'+error.message,true,group[0].spec.group+':'+index)
    } finally {
      busy=savingFeedback=false
      update()
    }
  }
  function bind(box,items,label) {
    const ids=items.map(s=>s.id)
    checks.push([box,ids])
    box.setAttribute('aria-label',label)
    box.onchange=()=>{
      for (const id of ids) box.checked ? picked.add(id) : picked.delete(id)
      update()
    }
  }
  function render(snapshot) {
    const expanded=snapshot && new Set(snapshot.expanded)
    list.replaceChildren()
    list.parentElement.scrollTop=0
    checks=[]
    bind(all,items,'全选可处理的建议')
    function row(parent,label,group,icon,depth,key,open=false) {
      const line=el('trRow').content.firstElementChild.cloneNode(true)
      const details=line.querySelector('details')
      bind(line.querySelector('input'),group,label)
      line.style.setProperty('--depth',depth)
      details.dataset.key=key
      details.open=expanded ? expanded.has(key) : open
      line.querySelector('.tr-icon use').setAttribute('href','#'+icon)
      const name=line.querySelector('.tr-name')
      name.textContent=name.title=label
      const count=group.filter(s=>s.conflict).length
      if (count) line.querySelector('.tr-label').append(node('span',count+' 条冲突','tr-warn'))
      line.querySelector('.tr-amount').textContent=group.length+' 条'
      parent.append(line)
      return details
    }
    function groupBy(group,key) {
      const map=new Map()
      for (const s of group) {
        const k=key(s)
        if (!map.has(k)) map.set(k,[])
        map.get(k).push(s)
      }
      return map
    }
    function file(parent,label,group,depth) {
      const item=group[0]
      const section=mode.value==='spec' ? ['spec',item.spec?.group,item.spec?.decision] :
        mode.value==='batch' ? item.batch : null
      const key=JSON.stringify(['file',item.path,section])
      const details=row(parent,label,group,'pageIcon',depth,key)
      const summary=details.querySelector('summary')
      summary.setAttribute('aria-label','展开或折叠修改对照，'+item.path)
      const button=node('button',undefined,'tr-file')
      button.type='button'
      button.title='在本篇审阅中打开 '+item.path
      button.setAttribute('aria-label',button.title)
      button.append(...summary.querySelectorAll('.tr-icon,.tr-label,.tr-amount'))
      button.onclick=event=>{
        event.preventDefault()
        event.stopPropagation()
        return jump(item,button)
      }
      summary.append(button)
      const comparisons=[]
      for (const s of group) {
        const change=node('div',undefined,'tr-change')
        const pick=node('label'),box=node('input')
        box.type='checkbox'
        bind(box,[s],s.path+'，第 '+s.number+' 条建议'+(s.conflict?'，有冲突':''))
        pick.append(box)
        change.append(pick)
        if (s.conflict) {
          const hint=s.latestId ? '建议重叠 · '+(s.olderIds?'最新':'较早')+(s.textConflict?' · 正文已变':'') :
            s.textConflict===false ? '建议重叠' : '正文已变'
          const actions=node('div',undefined,'tr-options')
          change.append(node('strong',hint),actions)
          function action(label,fn) {
            const button=node('button',label)
            button.onclick=fn
            actions.append(button)
          }
          if (s.latestId) action('保留最新建议',()=>keep(s.id))
          action('重新生成',()=>regenerate(s.id))
          const individual=node('details')
          individual.dataset.key='conflict:'+s.id
          individual.open=!!expanded?.has(individual.dataset.key)
          individual.append(node('summary','单独审阅'))
          const acceptOne=node('button',s.textConflict===false?'接受此条':'替换我的内容')
          acceptOne.onclick=()=>decide('accept',s)
          const rejectOne=node('button','拒绝此条')
          rejectOne.onclick=()=>decide('reject',s)
          individual.append(rejectOne)
          if (s.start>=0) individual.append(acceptOne)
          change.append(individual)
        }
        const original=node('pre',undefined,'tr-before'),proposed=node('pre',undefined,'tr-after')
        change.append(original)
        if (s.conflict && s.textConflict!==false) change.append(node('pre','当前内容\n'+(s.current||'无法定位原文'),'tr-current'))
        change.append(proposed)
        comparisons.push(()=>{
          showDiff(original,proposed,s.before,s.after)
          original.prepend(node('strong','原文'))
          proposed.prepend(node('strong','建议'))
        })
        details.append(change)
      }
      // Most documents stay collapsed during batch review.
      function compare() {
        if (!details.open) return
        for (const draw of comparisons) draw()
        details.removeEventListener('toggle',compare)
      }
      if (details.open) compare()
      else details.addEventListener('toggle',compare)
    }
    function folders(parent,group,depth) {
      for (const [name,subset] of groupBy(group,s=>s.path.split('/')[depth])) {
        if (subset[0].path.split('/').length===depth+1) file(parent,name,subset,depth)
        else folders(row(parent,name,subset,'folderIcon',depth,
          'folder:'+subset[0].path.split('/').slice(0,depth+1).join('/'),depth===0),subset,depth+1)
      }
    }
    function decisions(sorted) {
      const features=groupBy(sorted,s=>s.spec?.group)
      const legacy=features.get(undefined)
      features.delete(undefined)
      for (const [key,group] of features) {
        const {feature,requests,constraints,cases}=group[0].spec
        const root=row(list,feature,group,'read',0,'feature:'+key,true)
        root.className='tr-feature'
        if (cases) root.append(experience(group,expanded,drafts,
          (index,answer)=>saveFeedback(group,index,answer),cancelFeedback))
        const history=node('details',undefined,'tr-requests')
        history.dataset.key='requests:'+key
        history.open=!!expanded?.has(history.dataset.key)
        history.append(node('summary','原话与约束（送审方提供）'))
        facts(history,requests.map((text,i)=>[i?'后续补充':'原始需求',text]))
        facts(history,[['已确认约束',constraints]])
        for (const [id,changes] of groupBy(group,s=>s.spec.decision)) {
          const files=groupBy(changes,s=>s.path)
          const detail=row(root,changes[0].spec.title,changes,'reviewIcon',1,
            JSON.stringify(['decision',key,id]),true)
          detail.className='tr-decision'
          const evidence=decisionDetails(detail,changes,files.size)
          evidence.dataset.key=JSON.stringify(['evidence',key,id])
          evidence.open=!!expanded?.has(evidence.dataset.key)
          for (const [path,g] of files) file(evidence,path,g,2)
        }
        root.append(history)
      }
      if (legacy) {
        const rest=row(list,'未关联决策',legacy,'reviewIcon',0,'legacy',true)
        for (const [path,g] of groupBy(legacy,s=>s.path)) file(rest,path,g,1)
      }
    }
    // The same timestamp is shared by all documents in a submission. A
    // previous folder sort must not change their order when returning here.
    const byPath=(a,b)=>a.path.localeCompare(b.path,'zh-CN')
    if (mode.value==='batch') {
      const sorted=items.slice().sort((a,b)=>(b.submittedAt||0)-(a.submittedAt||0) ||
        String(a.batch).localeCompare(String(b.batch)) || byPath(a,b))
      for (const [key,group] of groupBy(sorted,s=>s.batch)) {
        const date=group[0].submittedAt
        const label=(date ? new Date(date).toLocaleString('zh-CN') : '历史提交')+' · '+key.slice(-6)
        const details=row(list,label,group,'reviewIcon',0,'batch:'+key)
        for (const [path,g] of groupBy(group,s=>s.path)) file(details,path,g,1)
      }
    } else if (mode.value==='spec') decisions(items.slice().sort(byPath))
    else folders(list,items.slice().sort(byPath),0)
    if (!items.length && !data.unavailable.length) list.append(node('p','暂无待审建议','tr-empty'))
    const conflicts=items.filter(s=>s.conflict).length

    if (conflicts) list.prepend(node('p','有 '+conflicts+' 条冲突。批量接受会跳过冲突，批量拒绝会移除所选冲突。','tr-notice'))
    if (data.unavailable.length) list.prepend(node('p','无法读取：'+data.unavailable.join('、'),'tr-notice'))
    syncExpansion()
    update()
  }
  async function load(message='', {selectAll=false,warning=false}={}) {
    const current=loading=new AbortController()
    busy=true
    drafts.clear()
    picked.clear()
    items=[]
    checks=[]
    el('trTotal').textContent=''
    list.replaceChildren()
    syncExpansion()
    bind(all,[],'全选可处理的建议')
    update()
    report('正在加载…')
    try {
      const result=await request('taskreview',{},current.signal)
      if (current!==loading) return
      data=result
      items=data.documents.flatMap(doc=>doc.items.map((s,i)=>({...s,documentId:doc.id,path:doc.name,number:i+1})))
      const snapshot=selectAll && restore && restore.scope===data.scope ? restore : null
      restore=null
      if (snapshot) mode.value=snapshot.mode
      else if (mode.value==='spec' && lastScope!==data.scope) mode.value='path'
      lastScope=data.scope
      const previous=snapshot && new Set(snapshot.picked)
      if (selectAll) for (const item of items) {
        if (!previous || previous.has(item.id)) picked.add(item.id)
      }
      const files=data.documents.filter(doc=>doc.items.length).length
      el('trTotal').textContent=items.length ? files+' 篇文档 · '+items.length+' 条建议' : ''
      render(snapshot)
      report(message,warning)
      if (snapshot) scroller.scrollTop=snapshot.scroll
    } catch(e) {
      if (current!==loading) return
      data=null
      report(message+' '+e.message,true)
    } finally {
      if (current===loading) {
        loading=null
        busy=false
        update()
      }
    }
  }
  async function regenerate(one) {
    if (busy || !data || feedbackWarning()) return
    const chosen=targets(one)
    const groups=Object.fromEntries(chosen.filter(s=>s.olderIds).map(s=>[s.id,s.olderIds]))
    const wanted=new Set(chosen.map(s=>s.id))
    const jobs=[]
    for (const {id,name,version,items} of data.documents) {
      const ids=items.filter(s=>wanted.has(s.id)).map(s=>s.id)
      for (let i=0;i<ids.length;i+=100) jobs.push({id,name,version,groups,ids:ids.slice(i,i+100)})
    }
    const total=jobs.reduce((n,j)=>n+j.ids.length,0)
    if (!total || !confirm('请 Codex 根据最新正文和每组最新建议重新生成 '+total+' 条建议？成功后替换整组旧建议（含其他批次的重叠项），正文不变。')) return
    busy=true
    update()
    let done=0,processed=0
    const errors=[]
    for (const job of jobs) {
      report('正在生成 '+job.name+'（已处理 '+done+' / '+total+'）')
      try {
        const result=await request('regenerate',{scope:data.scope,...job})
        processed+=result.processed
        if (result.retained) errors.push(job.name+' 部分建议未生成')
      } catch(e) { errors.push(job.name+' '+e.message) }
      done+=job.ids.length
    }
    await load('已重新生成 '+processed+' 条。'+errors.join(' '),{warning:errors.length>0})
  }
  retry.onclick=()=>regenerate()
  latest.onclick=()=>keep()
  function keep(one) {
    if (busy || !data || feedbackWarning()) return
    const groups=targets(one).filter(s=>s.olderIds)
    const ids=new Set(groups.flatMap(s=>[s.id,...s.olderIds]))
    if (!ids.size || !confirm('保留 '+groups.length+' 组中的最新建议，移除 '+(ids.size-groups.length)+' 条旧建议（含其他批次的重叠项）？最新建议仍待审，正文不变。')) return
    return decide('latest',null,ids)
  }
  async function decide(decision,one,ids=one?new Set([one.id]):picked) {
    if (busy || !data || !ids.size || feedbackWarning()) return
    const selection=data.documents.map(({id,name,version,items})=>({id,name,version,
      ids:items.filter(s=>ids.has(s.id)).map(s=>s.id)})).filter(d=>d.ids.length)
    const verb=decision==='latest'?'移除旧建议':decision==='accept'?'接受':'拒绝'
    const note=decision==='reject'?'所选建议将从待审列表移除，正文不变。':
      one?'这会将此条建议写入原文。':'将跳过冲突。'
    if (decision!=='latest' && !confirm('确认'+verb+' '+selection.length+' 篇文档中的 '+ids.size+' 条建议？'+note)) return
    busy=true
    update()
    report('正在处理…')
    try {
      const r=await submit({scope:data.scope,selection,decision,individual:!!one})
      await load('已'+verb+' '+r.processed+' 条。'+(r.skipped?'有 '+r.skipped+' 条冲突，请保留最新建议、重新生成或单独审阅。':'')+
        (r.failed.length?'处理失败：'+r.failed.join('、'):'')+(r.warning?' '+r.warning:''),
        {warning:!!(r.skipped || r.failed.length || r.warning)})
    } catch(e) { await load(e.message,{warning:true}) }
  }
  el('taskPending').onclick=async()=>{
    if (dialog.open || busy && !loading || !await ready()) return
    // A dismissed read may still be in flight. Only reads can be replaced.
    loading?.abort()
    dialog.showModal()
    await load('',{selectAll:true})
  }
  el('trClose').onclick=()=>{ if (!feedbackWarning()) dialog.close() }
  el('trRefresh').onclick=()=>{ if (!feedbackWarning()) return load() }
  mode.onchange=()=>{if (data) render()}
  accept.onclick=()=>decide('accept')
  reject.onclick=()=>decide('reject')
  return {
    feedbackWarning,
    get unsaved() { return savingFeedback || !!unsavedDraft() },
  }
}
