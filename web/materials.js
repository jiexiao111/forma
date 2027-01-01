const number = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:1})
function fileSize(bytes) {
  if (bytes < 1024) return number.format(bytes) + ' B'
  if (bytes < 1024 ** 2) return number.format(bytes / 1024) + ' KB'
  return number.format(bytes / 1024 ** 2) + ' MB'
}

const folder = '<svg aria-hidden="true" viewBox="0 0 20 20"><path d="M2 6V4a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1ZM2 8h16"/></svg>'
const paper = '<svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4 2h8l4 4v12H4ZM11 2v5h5M7 11h6M7 14h4"/></svg>'
const copyIcon = '<svg aria-hidden="true" viewBox="0 0 20 20"><rect x="7" y="7" width="10.5" height="11" rx="2"/><path d="M4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4"/></svg>'
const checkIcon = '<svg aria-hidden="true"><use href="#check"/></svg>'

function markdownReference(item, path) {
  const target = path.replace(/[\s%#?()<>\[\]&`]/gu, char =>
    char==='(' ? '%28' : char===')' ? '%29' : encodeURIComponent(char))
  const label = item.name.replaceAll('[','\\[').replaceAll(']','\\]')
  return (item.kind==='image' ? '!' : '') + '[' + label + '](' + target + ')'
}

export function createMaterials(parent, request) {
  parent.innerHTML = `
    <div class="mat-actions">
      <label class="mat-search">
        <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.75"/><path d="m13 13 4.5 4.5"/></svg>
        <input type="search" name="material-search" aria-label="搜索素材" placeholder="搜索素材…" autocomplete="off" spellcheck="false">
      </label>
      <button type="button" class="mat-refresh" aria-label="刷新素材" title="刷新素材">
        <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M16.4 7a7 7 0 1 0 0 6M17 3v5h-5"/></svg>
      </button>
      <button type="button" class="mat-folder" aria-label="在访达中打开" title="在访达中打开">${folder}<span>在访达中打开</span></button>
      <button type="button" class="mat-add"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4 10h12M10 4v12"/></svg>添加素材</button>
      <input type="file" aria-label="选择素材文件" multiple hidden>
    </div>
    <p class="mat-status" role="status"></p>
    <p class="mat-copy-status sr-only" role="status"></p>
    <p class="mat-error" role="alert"></p>
    <div class="mat-empty" hidden>
      ${folder}
      <h2>还没有素材</h2>
      <p>将图片或参考文件拖到这里，或点击「添加素材」。</p>
    </div>
    <ul class="mat-list" aria-label="素材列表"></ul>
    <div class="mat-drop" hidden>松开即可添加素材</div>`

  const q = selector => parent.querySelector(selector)
  const search = q('input[type=search]'), picker = q('input[type=file]')
  const add = q('.mat-add'), refresh = q('.mat-refresh'), reveal = q('.mat-folder')
  const list = q('.mat-list'), empty = q('.mat-empty'), drop = q('.mat-drop')
  const status = q('.mat-status'), error = q('.mat-error')
  const copyStatus = q('.mat-copy-status')
  let active, picking, items = [], currentPreview, incomplete = false
  let loading
  const uploads = new Map()
  const url = id => 'scope=' + encodeURIComponent(id)
  const referencePath = item => '../'.repeat(active.depth) + item.relativePath
  let copyFeedback

  function clearCopy() {
    if (!copyFeedback) return
    const {button, manual, timer} = copyFeedback
    window.clearTimeout(timer)
    manual?.remove()
    button.classList.remove('copied')
    button.innerHTML = button.classList.contains('mat-copy') ? copyIcon : '复制引用'
    copyStatus.textContent = ''
    copyFeedback = null
  }

  function copyButton(item, compact = false) {
    const button = document.createElement('button')
    button.type = 'button'
    button.title = '复制引用'
    button.setAttribute('aria-label', '复制引用 · ' + item.relativePath)
    if (compact) button.className = 'mat-copy'
    button.innerHTML = compact ? copyIcon : '复制引用'
    button.onclick = async () => {
      clearCopy()
      // The material list survives document switches. Resolve the path at click time.
      const link = markdownReference(item, referencePath(item))
      const attempt = copyFeedback = {button}
      try {
        await navigator.clipboard.writeText(link)
      } catch {
        if (attempt !== copyFeedback || !button.isConnected) return
        const manual = attempt.manual = document.createElement('label')
        manual.className = 'mat-manual'
        manual.textContent = '请手动复制'
        const input = document.createElement('input')
        input.readOnly = true
        input.value = link
        manual.append(input)
        const anchor = compact ? button : button.parentElement
        anchor.after(manual)
        input.focus()
        input.select()
        return
      }
      if (attempt !== copyFeedback || !button.isConnected) return
      button.classList.add('copied')
      button.innerHTML = compact ? checkIcon : '已复制'
      copyStatus.textContent = '已复制 ' + item.name + ' 的引用'
      attempt.timer = window.setTimeout(clearCopy, 1800)
    }
    return button
  }

  function closePreview() {
    if (!currentPreview) return
    const {button, area, controller} = currentPreview
    controller.abort()
    button.setAttribute('aria-expanded','false')
    area.remove()
    currentPreview = null
  }

  async function preview(button, item, path) {
    const closing = currentPreview?.button === button
    closePreview()
    if (closing) return
    const area = document.createElement('div')
    area.className = 'mat-preview'
    button.parentElement.append(area)
    button.setAttribute('aria-expanded','true')
    const controller = new AbortController()
    currentPreview = {button,area,controller}
    const unavailable = '无法预览，请在访达中查看原文件。'
    if (item.kind === 'image') {
      const image = document.createElement('img')
      image.alt = item.name
      image.onerror = () => { image.replaceWith(unavailable) }
      image.src = path
      area.append(image)
    } else if (item.kind === 'text') {
      area.textContent = '正在读取…'
      try {
        const response = await fetch(path, {signal:controller.signal, cache:'no-store'})
        if (!response.ok) throw new Error()
        const text = await response.text()
        if (controller.signal.aborted) return
        const pre = document.createElement('pre')
        pre.tabIndex = 0
        pre.translate = false
        pre.textContent = text || '文件内容为空。'
        area.replaceChildren(pre)
      } catch { area.textContent = unavailable }
    } else area.textContent = '此格式暂不支持预览，请在访达中打开。'
    if (controller.signal.aborted) return
    if (item.relativePath) {
      const actions = document.createElement('div')
      actions.className = 'mat-reference'
      const source = document.createElement('code')
      source.className = 'scroll-name'
      source.translate = false
      currentPreview.updateReference = () => {
        source.textContent = source.title = referencePath(item)
      }
      currentPreview.updateReference()
      actions.append(source,copyButton(item))
      area.append(actions)
    }
    area.scrollIntoView?.({block:'nearest'})
  }

  function row(item) {
    const path = './material?' + url(active.id) + '&id=' + encodeURIComponent(item.id)
    const li = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'mat-row'
    button.setAttribute('aria-expanded','false')
    button.innerHTML = `<span class="mat-icon">${paper}</span>
      <span class="mat-info"><span class="mat-name scroll-name" translate="no"></span><span class="mat-size"></span></span>
      <span class="mat-used"></span>
      <svg class="mini" aria-hidden="true"><use href="#chevron"/></svg>`
    if (item.kind === 'image') {
      const thumb = document.createElement('img')
      thumb.width = thumb.height = 34
      thumb.loading = 'lazy'
      thumb.alt = ''
      const icon = button.querySelector('.mat-icon')
      thumb.onerror = () => { icon.innerHTML = paper }
      thumb.src = path
      icon.replaceChildren(thumb)
    }
    button.title = item.relativePath || item.name
    button.querySelector('.mat-name').textContent = item.name
    const origin = item.relativePath?.split('/')[0]
    const size = button.querySelector('.mat-size')
    if (active.shared && origin) {
      const folderName = document.createElement('span')
      folderName.className = 'scroll-name'
      folderName.translate = false
      folderName.textContent = origin
      size.append(folderName,' · ')
    }
    size.append(fileSize(item.size))
    button.querySelector('.mat-used').textContent = item.used
      ? (active.shared ? number.format(item.referenceCount) + ' 篇引用' : '已引用')
      : (incomplete ? '未确认' : '未引用')
    button.dataset.used = String(item.used)
    button.onclick = () => preview(button, item, path)
    li.append(button)
    if (item.relativePath) li.append(copyButton(item, true))
    return li
  }

  function render() {
    clearCopy()
    closePreview()
    const query = search.value.trim().toLowerCase()
    const matches = items.filter(item => (item.relativePath || item.name).toLowerCase().includes(query))
    list.replaceChildren(...matches.map(row))
    empty.hidden = items.length !== 0
    status.textContent = uploads.get(active.id) || (items.length && !matches.length ? '没找到匹配的素材，请换个关键词。'
      : incomplete ? '部分文档无法读取，引用统计可能不完整。' : '')
  }

  function stopLoading() {
    loading?.abort()
    loading = null
    refresh.disabled = false
  }

  function deferUpdate() {
    if (!currentPreview && !list.contains(document.activeElement)) return false
    stopLoading()
    status.textContent = '素材有更新，点击「刷新素材」查看。'
    return true
  }

  async function reload(automatic = false) {
    stopLoading()
    const controller = loading = new AbortController()
    refresh.disabled = true
    error.textContent = ''
    status.textContent = '正在读取素材…'
    empty.hidden = true
    try {
      const data = await request('materials?' + url(active.id), undefined, controller.signal)
      // A preview may have opened while an automatic refresh was in flight.
      if (controller.signal.aborted || automatic && deferUpdate()) return
      items = data.items
      incomplete = data.incomplete
      render()
    } catch (e) {
      if (controller.signal.aborted) return
      status.textContent = ''
      error.textContent = e.message
    } finally {
      if (controller === loading) {
        loading = null
        refresh.disabled = false
      }
    }
  }

  async function upload(files) {
    if (!active || !files.length || uploads.has(active.id)) return
    const id = active.id
    const errors = []
    add.disabled = true
    error.textContent = ''
    for (const [index,file] of files.entries()) {
      const progress = '正在添加素材 ' + number.format(index + 1) + ' / ' + number.format(files.length) + '…'
      uploads.set(id, progress)
      if (active?.id === id) status.textContent = progress
      try {
        if (file.size > 32 * 1024 ** 2) throw new Error('请选择不超过 32 MB 的文件。')
        const response = await fetch('./material?' + url(id) + '&name=' + encodeURIComponent(file.name), {
          method:'POST', headers:{'Content-Type':'application/octet-stream'}, body:file, signal:AbortSignal.timeout(60000),
        })
        if (!response.ok) {
          const result = await response.json()
          throw new Error(result.error || '添加失败，请刷新后重试。')
        }
      } catch (e) {
        errors.push(file.name + '　' + (e instanceof TypeError || e.name === 'TimeoutError' ? '连接失败，请刷新后重试。' : e.message))
      }
    }
    uploads.delete(id)
    if (active?.id !== id) return
    add.disabled = false
    search.value = ''
    await reload()
    if (active?.id !== id) return
    if (errors.length) error.textContent = errors.join('\n')
    const added = files.length - errors.length
    if (added && !search.value) status.textContent = '已添加 ' + number.format(added) + ' 个素材'
  }

  refresh.onclick = () => reload()
  reveal.onclick = async () => {
    const doc = active
    try { await request('reveal', {scope:doc.id}) }
    catch (e) { if (active === doc) error.textContent = e.message }
  }
  search.oninput = render
  add.onclick = () => { picking = active; picker.click() }
  picker.onchange = () => {
    if (picking === active) void upload(Array.from(picker.files))
    picker.value = ''
  }
  parent.addEventListener('keydown', e => {
    if (e.key === 'Escape' && copyFeedback?.manual?.contains(e.target)) {
      copyFeedback.button.focus()
      clearCopy()
      return
    }
    if (e.key !== 'Escape' || !currentPreview) return
    const {button} = currentPreview
    closePreview()
    button.focus()
  })
  parent.ondragover = e => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    if (add.disabled) return
    e.dataTransfer.dropEffect = 'copy'
    drop.hidden = false
  }
  parent.ondragleave = e => { if (!parent.contains(e.relatedTarget)) drop.hidden = true }
  parent.ondrop = e => {
    e.preventDefault()
    drop.hidden = true
    if (!add.disabled) void upload(Array.from(e.dataTransfer.files))
  }

  function hide() {
    stopLoading()
    active = picking = null
    clearCopy()
    closePreview()
    list.replaceChildren()
    items = []
    search.value = status.textContent = error.textContent = ''
    empty.hidden = drop.hidden = true
  }
  return {
    get uploading() { return uploads.size>0 },
    show(doc) {
      const depth=doc.directory ? doc.directory.split('/').length : 0
      if (active && active.id === doc.materialScope) {
        if (active.depth!==depth) {
          active.depth=depth
          clearCopy()
          currentPreview?.updateReference?.()
        }
        if (active.revision!==doc.materialRevision) {
          active.revision=doc.materialRevision
          if (!deferUpdate()) return reload(true)
        }
        return
      }
      hide()
      active = {id:doc.materialScope, shared:doc.folderBound, depth, revision:doc.materialRevision}
      search.setAttribute('aria-label',doc.folderBound ? '搜索任务素材' : '搜索素材')
      empty.querySelector('p').textContent = doc.folderBound
        ? '拖入图片或参考文件，任务里的所有文档都能使用。'
        : '将图片或参考文件拖到这里，或点击「添加素材」。'
      add.disabled = uploads.has(active.id)
      return reload()
    },
    hide,
  }
}
