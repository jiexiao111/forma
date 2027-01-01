export function showPermission(row,kind) {
  const label=row.querySelector('.session-permission')
  const text=kind==='ordinary' ? '沿用 Codex 原权限' : kind==='readonly' ? '只读保护'
    : kind==='unverified' ? '只读权限待核实' : ''
  if (label.textContent!==text) {
    label.textContent=text
    label.hidden=!text
    label.dataset.kind=kind || ''
  }
  return text
}

// Reuse the session menu so choosing a conversation never covers the editor
// with a second dialog. Only the confirmation button can change the binding.
export function setupBinding({request,submit,state}) {
  const get=id=>document.getElementById(id)
  const panel=get('sessionPanel'), picker=get('bindPicker'), browse=get('bindBrowse')
  const search=get('bindSearch'), results=get('bindResults'), status=get('bindStatus')
  const more=get('bindMore'), prompt=get('bindPrompt'), confirm=get('confirmBind')
  let context, selected, response, timer, cursor

  function close() {
    clearTimeout(timer)
    context=selected=response=cursor=null
    panel.classList.remove('picking')
    picker.hidden=prompt.hidden=true
    browse.hidden=false
    search.value=''
    results.replaceChildren()
  }
  function back() {
    if (selected) {
      prompt.hidden=true
      browse.hidden=false
      selected.button.focus()
      selected=null
    } else {
      close()
      get('bindThread').focus()
    }
  }
  function choose(item,button,description) {
    selected={item,button}
    const {boundTo}=item
    const target=context.name
    get('bindTitle').textContent=boundTo ? '改绑到「'+target+'」？' : '绑定到「'+target+'」？'
    get('bindTarget').textContent=description
    const effect=boundTo
      ? '这条会话将从「'+boundTo+'」移到「'+target+'」，成为当前会话。两个任务的文档、素材和待审建议都留在原处。'
      : '这条会话将成为当前会话。'+(context.currentId ? '原会话保留在历史会话中。' : '')
    get('bindDetails').textContent=effect+(item.kind==='ordinary' ? '会话的工程和权限保持不变。' : '会话仍以只读方式协作。')
    confirm.textContent=boundTo ? '确认改绑' : '确认绑定'
    browse.hidden=true
    prompt.hidden=false
    get('cancelBind').focus()
  }
  function option(item) {
    const button=document.createElement('button')
    button.append(get('sessionLabel').content.cloneNode(true))
    button.querySelector('.session-name').textContent=item.title
    const project=item.project || '未加入工程'
    button.querySelector('small span').textContent=project
    const name=[item.title,project,showPermission(button,item.kind)].filter(Boolean).join(' · ')
    if (item.boundTo) {
      const source=document.createElement('span')
      source.className='bound-task scroll-name'
      source.textContent='已绑定「'+item.boundTo+'」'
      button.append(source)
      button.title=name+' · '+source.textContent
    } else button.title=name
    button.onclick=()=>choose(item,button,name)
    return button
  }
  async function load() {
    const current=response=request('bindoptions',{query:search.value.trim(),cursor})
    status.textContent='正在读取会话…'
    if (document.activeElement===more) {
      status.tabIndex=-1
      status.focus({preventScroll:true})
    }
    more.disabled=true
    try {
      const page=await current
      if (current!==response) return
      const buttons=page.items.map(option)
      results.append(...buttons)
      if (document.activeElement===status && buttons.length) buttons[0].focus()
      cursor=page.nextCursor
      status.textContent=results.childElementCount ? '' : cursor ? '本页没有可选会话。' :
        search.value.trim() ? '没有匹配的会话。' : '暂无可绑定的会话。'
      more.hidden=!cursor
      more.textContent='加载更多'
    } catch (error) {
      if (current!==response) return
      status.textContent=error.message
      more.textContent='重试'
      more.hidden=false
    } finally {
      if (current===response) {
        more.disabled=false
        if (document.activeElement===status) (more.hidden ? search : more).focus()
      }
    }
  }
  function reset() {
    clearTimeout(timer)
    cursor=undefined
    response=null
    results.replaceChildren()
    more.hidden=true
    status.textContent=''
  }
  get('bindThread').onclick=()=>{
    const {id,session,materialScope,folder,folderBound,name}=state()
    context={id,currentId:session.currentId,materialScope,name:folderBound ? folder : name}
    panel.classList.add('picking')
    picker.hidden=false
    reset()
    search.focus()
    void load()
  }
  search.oninput=event=>{
    reset()
    if (!event.isComposing) timer=setTimeout(load,220)
  }
  more.onclick=load
  get('bindBack').onclick=get('cancelBind').onclick=back
  confirm.onclick=()=>{
    if (!selected) return
    const {item}=selected
    void submit('bind',{threadKey:item.key,currentId:context.currentId,transfer:!!item.boundTo})
  }
  return {
    close,back,
    get open() {return !picker.hidden},
    isSelected(key) {return selected?.item.key===key},
    update(disabled,pending) {
      get('bindThread').disabled=disabled
      get('cancelBind').disabled=!!pending
      confirm.disabled=disabled
      if (!context) return
      const {id,session,materialScope}=state()
      if (id!==context.id || materialScope!==context.materialScope || session.currentId!==context.currentId) {
        close()
        get('bindThread').focus()
        return
      }
      if (pending==='bind') confirm.textContent='正在绑定…'
    },
  }
}
