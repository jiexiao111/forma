// The view tabs share one document selector. Keyboard navigation never changes
// the underlying file until a user activates an option in the document list.
const get = id => document.getElementById(id)
const icon = id => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
  const use = document.createElementNS(svg.namespaceURI,'use')
  use.setAttribute('href','#' + id)
  svg.setAttribute('aria-hidden','true')
  svg.append(use)
  return svg
}

function showFolderPath(label,name,parent) {
  label.translate=false
  if (!parent) {
    label.className='file-name scroll-name'
    label.textContent=name
    return
  }
  const prefix=document.createElement('span'), leaf=document.createElement('span')
  label.className='folder-path'
  prefix.className='folder-parent scroll-name'
  prefix.textContent=parent
  leaf.className='file-name scroll-name'
  leaf.textContent=name
  label.replaceChildren(prefix,'/',leaf)
}

const composing=e=>e.isComposing || e.keyCode===229

function moveFocus(e,rows) {
  if (composing(e) || !['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
  e.preventDefault()
  const backwards=e.key==='ArrowUp' || e.key==='End'
  const active=document.activeElement
  const i=rows.indexOf(active.classList.contains('item-action') ? active.previousElementSibling : active)
  const index=e.key==='Home' ? 0 : e.key==='End' ? rows.length-1 :
    i<0 ? (backwards ? rows.length-1 : 0) : (i+(backwards ? -1 : 1)+rows.length)%rows.length
  rows[index].focus()
}

// Keep the row's open button and its disclosure separate. Only one set of
// actions is expanded at a time, so Escape can return to the right button.
function setupItemActions(list,busy) {
  let expanded
  function collapse(restore=false) {
    if (!expanded) return false
    expanded.actions.hidden=true
    expanded.action.setAttribute('aria-expanded','false')
    if (restore) expanded.action.focus()
    expanded=null
    return true
  }
  function row(open,index,options) {
    open.className='item-open'
    const group=document.createElement('div'), action=document.createElement('button')
    const actions=document.createElement('div')
    group.className='item-row'
    action.className='item-action'
    action.disabled=!options.length
    action.title=(action.disabled ? '此文件夹受保护，暂无可用操作 · ' : '更多操作 · ')+open.title
    action.setAttribute('aria-label',action.title)
    action.setAttribute('aria-expanded','false')
    action.append(icon('moreIcon'))
    actions.className='item-actions'
    actions.id=list.id+'-actions-'+index
    actions.setAttribute('role','group')
    actions.setAttribute('aria-label',open.title)
    actions.hidden=true
    action.setAttribute('aria-controls',actions.id)
    for (const [op,symbol,label,run] of options) {
      const button=document.createElement('button')
      button.className=op
      button.append(icon(symbol),label)
      if (op==='renamefolder' || op==='renamedocument') {
        button.setAttribute('aria-haspopup','dialog')
        button.setAttribute('aria-controls','renameForm')
      } else if (op==='removetask') {
        button.title='从全部任务和最近打开移除，保留本地文件夹和 Codex 会话'
      } else if (op!=='removerecent') button.setAttribute('aria-haspopup','dialog')
      button.onclick=()=>{ if (!busy()) run() }
      actions.append(button)
    }
    actions.onkeydown=e=>moveFocus(e,[...actions.children])
    action.onclick=()=>{
      if (busy()) return
      const show=actions.hidden
      collapse()
      if (!show) return
      expanded={action,actions}
      action.setAttribute('aria-expanded','true')
      actions.hidden=false
      actions.firstElementChild.focus()
      group.scrollIntoView?.({block:'nearest'})
    }
    group.append(open,action,actions)
    return group
  }
  return {row,collapse}
}

function setupRename(changeDocument,report) {
  const form=get('renameForm'), field=get('renameInput'), error=get('renameError')
  const folderButton=get('chooseFolder'), documentButton=get('filesButton')
  const confirm=get('renameConfirm'), cancel=get('renameCancel')
  let state, editing, submitting=false
  function close(restore=false) {
    if (!editing) return
    const {trigger}=editing
    form.hidden=true
    editing=null
    if (restore) trigger.focus()
  }
  function feedback(message='') {
    error.textContent=message
    field.setAttribute('aria-invalid',String(!!message))
    get('renameSuffix').textContent=editing && !editing.folder && !/\.(md|markdown)$/i.test(field.value.trim())
      ? editing.extension : ''
  }
  function allowed(folder,item) {
    if (!state || item.canRename===false) return false
    if (folder) return item.current ? (state.canRenameFolder ?? state.folderBound) : !!item.key
    return item.current ? !state.empty : state.folderBound
  }
  function start(folder,item) {
    const previous=item.name
    const trigger=folder ? folderButton : documentButton
    if (submitting) return
    if (!allowed(folder,item) || (item.current && previous!==(folder ? state.folder : state.name))) {
      trigger.focus()
      return report('名称或当前文档已变化，请重新选择。')
    }
    close()
    const extension=folder ? '' : previous.match(/\.(md|markdown)$/i)?.[0] || ''
    editing={trigger,previous,folder,extension,item,id:state.id,scope:state.materialScope}
    if (!folder) editing.directoryKey=item.directoryKey
    if (!item.current) {
      if (folder) editing.folderKey=item.key
      else editing.targetName=previous
    }
    get('renameLabel').textContent=folder ? '重命名文件夹' : '重命名文档'
    get('renameHint').textContent=folder ? (item.current ? '访达中的任务文件夹也会同步改名。' : '请在 Mac 确认窗口中核对文件夹路径。') : ''
    form.dataset.folder=String(folder)
    field.value=previous.slice(0,previous.length-extension.length)
    feedback()
    form.hidden=false
    field.focus()
    field.select()
  }
  cancel.onclick=()=>close(true)
  field.oninput=()=>feedback()
  form.onsubmit=async e=>{
    e.preventDefault()
    if (!editing || submitting) return
    const name=field.value.trim()
    if (!name) {
      feedback(editing.folder ? '请输入文件夹名称。' : '请输入文档名称。')
      field.focus()
      return
    }
    const draft=editing
    if (name+get('renameSuffix').textContent===draft.previous) return close(true)
    submitting=field.readOnly=confirm.disabled=cancel.disabled=true
    const inForm=()=>form.contains(document.activeElement) || document.activeElement===document.body
    try {
      await changeDocument(draft.folder ? 'renamefolder' : 'renamedocument',name,draft)
      close(inForm())
    } catch(err) {
      if (editing!==draft) return report(err.message)
      feedback(err.message)
      if (inForm()) field.focus()
    } finally {
      submitting=field.readOnly=confirm.disabled=cancel.disabled=false
    }
  }
  const outside=e=>{
    if (editing && !submitting && !form.contains(e.target)) close()
  }
  document.addEventListener('pointerdown',outside)
  document.addEventListener('focusin',outside)
  return {
    options(folder,item,closeList,move) {
      if (!allowed(folder,item)) return []
      const type=folder ? 'folder' : 'document'
      return [
        ['rename'+type,'edit','重命名…',()=>{ closeList(); start(folder,item) }],
        ['move'+type,'moveIcon','移动到…',move]
      ]
    },
    show(next) {
      state=next
      if (editing && !submitting && (!allowed(editing.folder,editing.item) || editing.id!==state.id ||
          editing.scope!==state.materialScope || (editing.item.current && editing.previous!==(editing.folder ? state.folder : state.name)))) {
        close()
        report('名称或当前文档已变化，请重新选择。')
      }
    },
    escape() {
      if (!editing) return false
      if (!submitting) close(true)
      return true
    },
  }
}

function setupFolders(request,changeDocument,report,rename) {
  const trigger=get('chooseFolder'), panel=get('foldersPanel'), list=get('folderList')
  const picker=get('pickFolder'), tip=get('folderTip')
  const allTasks=get('allTasks'), back=get('backToRecent'), search=get('taskSearch')
  const count=get('taskCount'), heading=get('folderHeading')
  let browsing=false, tasks
  let token=0, pending=false
  const actions=setupItemActions(list,()=>pending)
  function close(restore=false) {
    if (panel.hidden) return false
    actions.collapse()
    token++
    tasks=undefined
    panel.hidden=true
    trigger.setAttribute('aria-expanded','false')
    if (restore) trigger.focus()
    return true
  }
  function message(text='',error=false) {
    tip.hidden=!text
    tip.textContent=text
    tip.dataset.error=String(error)
  }
  async function choose(folder,op=folder ? 'switchfolder' : 'choose') {
    if (pending) return
    if (folder?.current && op==='switchfolder') return close(true)
    pending=search.readOnly=true
    panel.setAttribute('aria-busy','true')
    message(op==='switchfolder' ? '正在打开任务…' : '')
    try {
      if (op==='removerecent' || op==='removetask') {
        const {folders}=await request(op,browsing && op==='removerecent'
          ? {folderKey:folder.recentKey,fromTasks:true} : {folderKey:folder.key})
        if (panel.hidden) return
        if (browsing) {
          tasks=folders
          renderTasks(folder.key)
        } else {
          actions.collapse()
          list.replaceChildren(...folders.map(entry))
          ;(list.querySelector('.item-open') ?? picker).focus()
        }
        message(op==='removetask'
          ? '已从列表移除，文件夹和 Codex 会话仍保留。'
          : '已从最近打开移除，文件和会话仍保留。')
        return
      }
      await changeDocument(op,folder?.key)
      close(true)
    } catch (e) {
      if (panel.hidden) report(e.message)
      else message(e.message,true)
    } finally {
      pending=search.readOnly=false
      panel.removeAttribute('aria-busy')
    }
  }
  function entry(folder,index) {
    const row=document.createElement('button'), label=document.createElement('span')
    showFolderPath(label,folder.name,folder.parent)
    row.title=label.textContent
    row.setAttribute('aria-label',row.title)
    row.append(icon('folderIcon'),label)
    if (folder.current) {
      row.setAttribute('aria-current','true')
      row.append(icon('check'))
    }
    row.onclick=()=>choose(folder)
    const options=rename.options(true,folder,close,()=>choose(folder,'movefolder'))
    const canTrash=options.length>0 && !folder.name.startsWith('.')
    if (!browsing || folder.recentKey) {
      options.push(['removerecent','close','从最近打开移除',()=>choose(folder,'removerecent')])
    }
    if (browsing) options.push(['removetask','removeTaskIcon','从列表移除',()=>choose(folder,'removetask')])
    if (canTrash) options.push(['trashfolder','trashIcon','将文件夹移到废纸篓…',()=>choose(folder,'trashfolder')])
    return actions.row(row,index,options)
  }
  function filterTasks() {
    if (!tasks || pending) return
    renderTasks()
  }
  function renderTasks(restoreKey) {
    actions.collapse()
    const query=search.value.trim().normalize().toLowerCase()
    const matches=query ? tasks.filter(f=>[f.parent,f.name].filter(Boolean).join('/').normalize().toLowerCase().includes(query)) : tasks
    list.replaceChildren(...matches.map(entry))
    if (restoreKey) {
      const row=list.children[matches.findIndex(folder=>folder.key===restoreKey)]
      ;(row?.querySelector('.item-action:enabled') ?? row?.querySelector('.item-open') ?? search).focus()
    } else list.scrollTop=0
    count.textContent=query ? matches.length+' / '+tasks.length : tasks.length+' 个任务'
    message(matches.length ? '' : query ? '没有匹配的任务，试试其他名称。' : '还没有任务。选择文件夹后，它会显示在这里。')
  }
  async function open(direction=0,all=false) {
    if (pending) return
    const id=++token
    actions.collapse()
    browsing=all
    tasks=undefined
    panel.hidden=false
    trigger.setAttribute('aria-expanded','true')
    heading.textContent=all ? '全部任务' : '最近打开'
    allTasks.hidden=all
    back.hidden=count.hidden=get('taskFilter').hidden=!all
    count.textContent=search.value=''
    list.replaceChildren()
    list.scrollTop=0
    message(all ? '正在读取全部任务…' : '正在读取最近任务…')
    if (all) search.focus()
    try {
      const {folders}=await request(all ? 'tasks' : 'folders',{})
      if (token!==id || pending) return
      if (all) {
        tasks=folders
        filterTasks()
        return
      }
      list.replaceChildren(...folders.map(entry))
      message(folders.length ? '' : '暂无最近打开的任务文件夹')
    } catch (e) {
      if (token!==id) return
      message(e.message,true)
    }
    if (direction && !panel.contains(document.activeElement)) {
      const target=direction<0 ? picker : list.querySelector('.item-open') ?? allTasks
      target.focus()
    }
  }
  function showRecent() {
    if (pending) return
    void open()
    allTasks.focus()
  }
  allTasks.onclick=()=>open(0,true)
  back.onclick=showRecent
  search.oninput=filterTasks
  trigger.onclick=e=>panel.hidden ? open(e.detail===0 ? 1 : 0) : close()
  picker.onclick=()=>choose()
  function navigate(e) {
    if (composing(e) || e.target.closest('.item-actions')) return
    if (e.target===search) {
      if (e.key==='Enter') {
        e.preventDefault()
        list.querySelector('.item-open')?.click()
        return
      }
      if (!['ArrowDown','ArrowUp'].includes(e.key)) return
    }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
    if (panel.hidden) {
      e.preventDefault()
      return void open(e.key==='ArrowUp' || e.key==='End' ? -1 : 1)
    }
    moveFocus(e,[...(browsing ? [back,search] : [allTasks]),...list.querySelectorAll('.item-open'),picker])
  }
  trigger.onkeydown=panel.onkeydown=navigate
  const outside=e=>{
    if (!panel.contains(e.target) && !trigger.contains(e.target)) close()
  }
  document.addEventListener('pointerdown',outside)
  document.addEventListener('focusin',outside)
  get('startFolder').onclick=()=>choose()
  return {close,escape() {
    if (panel.hidden) return false
    if (actions.collapse(true)) return true
    if (browsing && !pending) {
      if (document.activeElement===search && search.value) {
        search.value=''
        filterTasks()
      } else showRecent()
      return true
    }
    return close(true)
  }}
}

export function setupWorkspace({request, changeDocument, setPage, report}) {
  const rename=setupRename(changeDocument,report)
  const folders=setupFolders(request,changeDocument,report,rename)
  const tabs = [...get('taskTabs').children]
  const panel = get('filesPanel'), button = get('filesButton')
  const list = get('fileList'), tip = get('fileTip')
  const up = get('upDirectory'), create = get('newFile')
  const form = get('newFileForm'), input = get('newFileName')
  let token = 0, pending = false, current, scope, activeDirectory, listingId, directoryTarget
  const busy=()=>pending || list.hasAttribute('aria-busy')
  const actions=setupItemActions(list,busy)
  function message(text='',error=false) {
    tip.hidden = !text
    tip.dataset.error = String(error)
    tip.textContent = text
  }
  function close(restore=false) {
    if (panel.hidden) return
    actions.collapse()
    token++
    list.removeAttribute('aria-busy')
    panel.hidden = true
    button.setAttribute('aria-expanded','false')
    if (restore) button.focus()
  }
  const contents=get('directoryContents')
  let contentsRequest=0, contentsKey
  async function showContents(key) {
    const serial=++contentsRequest
    const target={id:current,scope}
    get('startDocument').disabled=true
    contents.hidden=false
    contents.setAttribute('aria-busy','true')
    contents.textContent='正在读取目录…'
    try {
      const data=await request('documents',{contents:true,directoryKey:key})
      if (serial!==contentsRequest) return
      contentsKey=data.directoryKey
      get('startDocument').disabled=false
      target.directoryKey=data.directoryKey
      const rows=[]
      function add(name,symbol,run) {
        const row=document.createElement('button'), label=document.createElement('span')
        row.title=name
        showFolderPath(label,name)
        const image=icon(symbol)
        if (symbol==='next') image.classList.add('reverse')
        row.append(image,label)
        row.onclick=run
        rows.push(row)
      }
      if (data.directory) add('返回上级 · '+data.directory,'next',()=>showContents(data.parentKey || 'root'))
      for (const dir of data.directories ?? []) add(dir.name,'folderIcon',()=>showContents(dir.key))
      for (const file of data.documents) add(file.name,'pageIcon',()=>act('select',file.name,target))
      contents.replaceChildren(...rows)
      if (!data.directories?.length && !data.documents.length) {
        const empty=document.createElement('p')
        empty.textContent='此目录暂无文档或文件夹'
        contents.append(empty)
      }
      if (key) rows[0]?.focus()
    } catch (error) {
      if (serial!==contentsRequest) return
      contents.textContent=error.message
      const retry=document.createElement('button')
      retry.textContent='重新读取'
      retry.onclick=()=>showContents(key)
      contents.append(retry)
    } finally {
      if (serial===contentsRequest) contents.removeAttribute('aria-busy')
    }
  }
  function directoryEntry(directory) {
    const row=document.createElement('button'), label=document.createElement('span')
    const arrow=icon('next')
    arrow.classList.add('mini')
    showFolderPath(label,directory.name)
    row.className='directory-open'
    row.title=directory.name
    row.setAttribute('aria-label','进入子目录，'+directory.name)
    row.append(icon('folderIcon'),label,arrow)
    row.onclick=()=>open(directory.key,1)
    return row
  }
  function entry(file,index) {
    const row = document.createElement('button')
    const label = document.createElement('span')
    showFolderPath(label,file.name)
    row.title = file.name
    row.append(icon('pageIcon'),label)
    if (file.pending) {
      const badge = document.createElement('span')
      badge.className = 'file-pending'
      badge.textContent = file.pending + ' 待审'
      row.append(badge)
    }
    if (file.current) {
      row.setAttribute('aria-current','true')
      row.append(icon('check'))
    }
    const target=directoryTarget
    row.onclick = () => file.current ? close(true) : act('select',file.name,target)
    const options=rename.options(false,{...file,directoryKey:target.directoryKey},close,()=>act('movedocument',file.name,target))
    options.push(['trashdocument','trashIcon','将文档移到废纸篓…',()=>act('trashdocument',file.name,target)])
    return actions.row(row,index,options)
  }
  async function open(key,direction=0,returnTo) {
    if (busy()) return
    const id = ++token
    actions.collapse()
    if (panel.hidden) {
      panel.hidden = false
      button.setAttribute('aria-expanded','true')
      up.hidden = create.hidden = form.hidden = true
      list.replaceChildren()
    }
    list.setAttribute('aria-busy','true')
    message('正在读取文档…')
    try {
      const data = await request('documents',key ? {directoryKey:key} : {})
      if (token!==id) return
      const {directory,directories=[],documents,bound,parentKey}=data
      const canCreate=bound || data.canCreateDraft
      if (directory && !data.directoryKey) throw new Error('子目录已变化，请重新打开文档列表。')
      directoryTarget={id:current,scope,directoryKey:data.directoryKey ?? (activeDirectory ? 'root' : undefined)}
      form.hidden = true
      up.hidden = !directory
      if (directory) {
        const parts=directory.split('/'), name=parts.pop()
        showFolderPath(get('documentDirectory'),name,parts.join('/'))
        up.title='返回上级目录 · '+directory
        up.setAttribute('aria-label','返回上级目录，当前为'+directory)
        up.onclick=()=>open(parentKey || 'root',1,name)
      }
      const children=directories.map(directoryEntry)
      list.replaceChildren(...children,...documents.map(entry))
      list.scrollTop=0
      create.hidden=!canCreate
      message(data.canCreateDraft ? '新文档将保存在草稿箱。' :
        !bound ? '点击顶栏的文件夹名选定任务文件夹后，即可切换和新建文档。' :
        !list.childElementCount ? '此目录暂无文档。' : '')
      const selected=list.querySelector('[aria-current]')
      const previous=children.find(row=>row.title===returnTo)
      if (direction) {
        const target=direction<0 && canCreate ? create : previous || selected || list.querySelector('button') || create
        target.focus()
      }
      else selected?.scrollIntoView?.({block:'nearest'})
      return canCreate
    } catch(e) { if (id===token) message(e.message,true) }
    finally { if (id===token) list.removeAttribute('aria-busy') }
  }
  async function act(action,name,target) {
    if (busy()) return
    pending = true
    form.querySelector('[type=submit]').disabled = true
    try {
      await changeDocument(action,name,target)
      close(action==='trashdocument' || action==='movedocument')
    } catch(e) {
      if (panel.hidden) return report(e.message)
      message(e.message,true)
      if (!form.hidden) input.focus()
    } finally {
      pending = false
      form.querySelector('[type=submit]').disabled = false
    }
  }
  button.onclick = e => panel.hidden ? open(undefined,e.detail===0 ? 1 : 0) : close()
  button.onkeydown=panel.onkeydown=e=>{
    if (composing(e) || e.target.closest('.item-actions,form')) return
    if (e.key==='ArrowRight' && e.target.matches('.directory-open')) {
      e.preventDefault()
      return e.target.click()
    }
    if (e.key==='ArrowLeft' && !panel.hidden && !up.hidden) {
      e.preventDefault()
      return up.click()
    }
    if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return
    if (panel.hidden) {
      e.preventDefault()
      return void open(undefined,e.key==='ArrowUp' || e.key==='End' ? -1 : 1)
    }
    const rows=[up,...list.querySelectorAll('.directory-open,.item-open'),create].filter(row=>!row.hidden)
    if (rows.length) moveFocus(e,rows)
  }
  get('startDocument').onclick=async()=>{
    if (await open(contents.hidden ? undefined : contentsKey) && !panel.hidden) create.click()
  }
  create.onclick = () => {
    if (busy()) return
    actions.collapse()
    create.hidden = true
    form.hidden = false
    message()
    input.value = ''
    input.focus()
  }
  get('cancelFile').onclick = () => {
    form.hidden = true
    message()
    create.hidden = false
    create.focus()
  }
  form.onsubmit = e => {
    e.preventDefault()
    if (!input.value.trim()) { message('请输入文档名称。',true); input.focus(); return }
    void act('create',input.value.trim(),directoryTarget)
  }
  const outside = e => {
    if (!panel.hidden && !panel.contains(e.target) && !button.contains(e.target)) close()
  }
  document.addEventListener('focusin',outside)
  document.addEventListener('pointerdown',outside)
  function activate(tab) {
    for (const choice of tabs) {
      choice.setAttribute('aria-selected', String(tab===choice))
      choice.tabIndex = tab===choice ? 0 : -1
    }
    setPage(tab===get('assetsTab'))
  }
  for (const tab of tabs) {
    tab.onclick = () => activate(tab)
    tab.onkeydown = e => {
      const target = {ArrowLeft:tabs[1-tabs.indexOf(tab)],ArrowRight:tabs[1-tabs.indexOf(tab)],
        Home:tabs[0],End:tabs[1]}[e.key]
      if (!target || target.disabled || composing(e)) return
      e.preventDefault()
      target.focus()
      activate(target)
    }
  }
  return {
    escape() {
      if (rename.escape() || folders.escape()) return true
      if (panel.hidden) return false
      if (actions.collapse(true)) return true
      if (!form.hidden) get('cancelFile').click()
      else close(true)
      return true
    },
    show(state) {
      rename.show(state)
      if (current!==state.id || listingId!==state.listingId || scope!==state.materialScope || activeDirectory!==state.directory) { close(); folders.close() }
      const reloadContents = current!==state.id || scope!==state.materialScope || contents.hidden
      listingId = state.listingId
      current = state.id
      scope = state.materialScope
      activeDirectory = state.directory
      if (!state.directoryView) {
        if (!contents.hidden) contentsRequest++
        contents.hidden=true
        get('startDocument').disabled=false
      } else if (reloadContents) void showContents('root')
      get('taskBar').hidden = false
      const folder = state.folder || '当前文件夹'
      const label=get('folderName'), trigger=get('chooseFolder')
      const path=state.folderParent ? state.folderParent+'/'+folder : folder
      if (label.textContent!==path || !trigger.hasAttribute('aria-label')) {
        showFolderPath(label,folder,state.folderParent)
        trigger.title = '切换任务文件夹 · ' + path
        trigger.setAttribute('aria-label','切换任务文件夹，当前为' + path)
      }
      trigger.disabled = !!state.local
      const filePath=state.directory ? state.directory+'/'+state.name : state.name
      if (get('filename').textContent!==filePath) {
        showFolderPath(get('filename'),state.name,state.directory)
        button.title = '切换文档 · ' + filePath
        button.setAttribute('aria-label','切换文档，当前为' + filePath)
      }
      if (state.local) {
        trigger.title=path
        trigger.setAttribute('aria-label',path)
        button.title=state.name
        button.setAttribute('aria-label',state.name)
      }
    }
  }
}
