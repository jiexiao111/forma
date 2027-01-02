// The Markdown source is the only editable buffer. File previews are resolved
// by the local service, never by navigating to a URL supplied by the author.
import {
  EditorState, Compartment, Annotation, EditorSelection, EditorView,
  Decoration, ViewPlugin, keymap, placeholder, WidgetType, history,
  historyKeymap, defaultKeymap, isolateHistory, markdownLanguage,
  markdownKeymap, syntaxTree,
} from './vendor.js'
import {inlineTarget, fileLink} from './images.js'
import {tableCommentSelection, tableLayout} from './tables.js'
import {documentWidths, widthHistory} from './tablewidths.js'
import {enlargeImage} from './zoom.js'
import {createChatMarks} from './chatmarks.js'

const markClass = {
  StrongEmphasis: 'strong', Emphasis: 'italic', Strikethrough: 'strike',
  InlineCode: 'code', Link: 'link',
}
const punctuation = new Set(['HeaderMark', 'QuoteMark', 'CodeMark', 'CodeInfo',
  'EmphasisMark', 'StrikethroughMark', 'LinkMark'])
const setByService = Annotation.define()
const imagesChanged = Annotation.define()

// Keep a preview under the pointer for the second click. If typing starts
// sooner, move the caret to the source before CodeMirror handles that key.
function deferEdit(root, edit) {
  function cancel() {
    clearTimeout(timer)
    document.removeEventListener('pointerdown', cancel, true)
    document.removeEventListener('keydown', settle, true)
  }
  function settle(e) {
    cancel()
    if (root.isConnected && e?.key !== 'Escape' && e?.target !== root) edit()
  }
  const timer = setTimeout(settle, 300)
  document.addEventListener('pointerdown', cancel, true)
  document.addEventListener('keydown', settle, true)
  return cancel
}

class ImagePreview extends WidgetType {
  constructor(image, id, cursor) {
    super()
    this.alt = image.alt
    this.id = id
    this.cursor = cursor
  }
  eq(other) {
    return this.alt === other.alt && this.id === other.id && this.cursor === other.cursor
  }
  toDOM(view) {
    const editable = this.cursor !== null
    const root = document.createElement(editable ? 'button' : 'span')
    root.className = 'md-image'
    root.setAttribute('aria-live', 'polite')
    root.onmousedown = e => e.preventDefault()
    let cancelEdit
    if (editable) {
      root.type = 'button'
      root.title = '编辑图片源码'
      root.setAttribute('aria-label', '编辑图片源码 · ' + (this.alt || '图片'))
      const edit = () => {
        cancelEdit?.()
        if (!root.isConnected) return
        const anchor = view.posAtDOM(root) + this.cursor
        view.dispatch({selection: {anchor}, scrollIntoView: true})
        view.focus()
      }
      root.onclick = e => {
        // Keep the widget under the pointer until the second click. Keyboard
        // activation and broken images can reveal the source immediately.
        if (!e.detail || !root.querySelector('img')?.naturalWidth) return edit()
        if (e.detail === 1) cancelEdit = deferEdit(root, edit)
      }
    }
    const fail = () => {
      root.classList.add('md-image-error')
      root.textContent = (this.alt ? this.alt + ' · ' : '') +
        (editable ? '图片加载失败，点击编辑源码' : '图片加载失败，请检查图片路径')
      if (editable) root.setAttribute('aria-label', root.textContent)
      view.requestMeasure()
    }
    if (this.id === undefined) {
      root.textContent = '保存后预览图片'
    } else if (!this.id) {
      fail()
    } else {
      const img = document.createElement('img')
      img.alt = this.alt
      img.draggable = false
      img.loading = 'lazy'
      // A cached image can have dimensions before its load event is delivered.
      const enlarge = e => {
        e.preventDefault()
        e.stopPropagation()
        cancelEdit?.()
        enlargeImage(img, e)
      }
      if (editable) root.ondblclick = enlarge
      else root.onclick = enlarge
      root.onkeydown = e => {
        if (!img.naturalWidth || (e.key !== ' ' && (editable || e.key !== 'Enter'))) return
        e.preventDefault()
        enlargeImage(img, e)
      }
      img.onload = () => {
        root.title = editable ? '单击编辑源码，双击放大预览' : '单击放大预览'
        if (!editable) {
          root.tabIndex = 0
          root.setAttribute('role', 'button')
          root.setAttribute('aria-label', '放大预览 · ' + (this.alt || '图片'))
        }
        root.setAttribute('aria-keyshortcuts', editable ? 'Space' : 'Enter Space')
        view.requestMeasure()
      }
      img.onerror = fail
      img.src = './image?id=' + encodeURIComponent(this.id)
      root.append(img)
    }
    return root
  }
  destroy(root) {
    const img = root.querySelector('img')
    if (img) img.onerror = img.onload = null
  }
}

function codeText(state, start) {
  const {doc} = state
  let block = syntaxTree(state).resolve(start, 1)
  while (block && !['CodeBlock','FencedCode'].includes(block.name)) block = block.parent
  if (!block) throw new Error('代码块已变化')
  // CodeText excludes fences, language labels and Markdown container prefixes.
  let text = '', end
  for (let part = block.firstChild; part; part = part.nextSibling) {
    if (part.name !== 'CodeText') continue
    text += doc.sliceString(part.from, part.to)
    end = part.to
  }
  // The parser normally leaves the newline before the closing fence out.
  const close = block.lastChild
  if (end != null && close.name === 'CodeMark' && end < doc.lineAt(close.from).from) text += '\n'
  return text
}

class CopyCode extends WidgetType {
  constructor(start) { super(); this.start = start }
  eq(other) { return this.start === other.start }
  toDOM(view) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'md-copy'
    button.setAttribute('aria-live', 'polite')
    // Standalone Markdown previews don't load the workbench's SVG symbols.
    const show = (label, icon) => {
      button.title = label
      button.setAttribute('aria-label', label)
      button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 20 20">' + icon + '</svg>'
    }
    const reset = () => show('复制', '<rect x="7" y="7" width="10.5" height="11" rx="2"/><path d="M4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4"/>')
    reset()
    button.onmousedown = event => event.preventDefault()
    let timer
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(codeText(view.state, this.start))
        show('已复制', '<path d="m4 10 4 4 8-9"/>')
      } catch {
        show('复制失败', '<circle cx="10" cy="10" r="8"/><path d="M10 6v5m0 3v.1"/>')
      }
      clearTimeout(timer)
      timer = setTimeout(reset, 1600)
    }
    return button
  }
}

class ListMarker extends WidgetType {
  constructor(checked) { super(); this.checked = checked }
  eq(other) { return this.checked === other.checked }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'md-symbol'
    if (this.checked === null) {
      span.textContent = '•'
      return span
    }
    // A rendered task marker is a preview, not a second editable checkbox.
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 20 20')
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', this.checked ? '已完成任务' : '未完成任务')
    svg.style.cssText = 'width:1em;height:1em;vertical-align:-.125em'
    const path = document.createElementNS(svg.namespaceURI, 'path')
    path.setAttribute('d', 'M5 2.5h10a2.5 2.5 0 0 1 2.5 2.5v10a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 15V5A2.5 2.5 0 0 1 5 2.5Z' +
      (this.checked ? 'M6 10l3 3 5-6' : ''))
    svg.append(path)
    span.append(svg)
    return span
  }
}

function decorate(view, mode, images, editing, changedAt) {
  const {state} = view
  const {doc} = state
  const selection = state.selection.main
  const active = mode === 'edit' && view.hasFocus
  const points = []
  const line = (at, cls) => points.push(Decoration.line({class: 'md-' + cls}).range(at))
  const mark = (a, b, cls) => {
    if (a < b) points.push(Decoration.mark({class: 'md-' + cls}).range(a, b))
  }
  for (const {from, to} of view.visibleRanges) {
    let covered = -1, previewLinkEnd = -1
    syntaxTree(state).iterate({from, to, enter(node) {
      const {from: a, to: b, name} = node
      if (a < covered) return false
      if (a === b) return
      const row = doc.lineAt(a)
      // Source reveals every delimiter, live editing only the selected lines.
      // The underlying text and its typographic roles are the same in all modes.
      const showMarkup = mode === 'source' || (active && a >= previewLinkEnd &&
        row.from <= selection.to && row.to >= selection.from)
      if (name === 'Image' && mode !== 'source' && b <= row.to) {
        const image = inlineTarget(node.node, (start, end) => doc.sliceString(start, end))
        if (!image) return false
        covered = image.to
        const id = images.get(image.target)
        // Opening a document or accepting a suggestion can put focus at zero.
        // Don't reveal a leading image until the user actually edits it.
        if (!showMarkup || (!editing && selection.empty && !selection.head)) {
          const widget = new ImagePreview(image, id, mode === 'edit' ? image.cursor - a : null)
          points.push(Decoration.replace({widget}).range(a, image.to))
        } else if (changedAt >= a && changedAt <= image.to && id !== undefined) {
          // Keep the editable source visible while previewing a changed path.
          const widget = new ImagePreview(image, id, image.cursor - image.to)
          points.push(Decoration.widget({widget, side: 1}).range(image.to))
        }
        return false
      }
      const heading = /^(ATX|Setext)Heading([1-6])$/.exec(name)
      if (heading) line(row.from, 'h' + heading[2])
      if (name === 'ListMark' && a === row.from && b === a + 1) {
        line(row.from, 'bullet')
        if (showMarkup) mark(a, b, 'marker')
      }
      if (name === 'QuoteMark') line(row.from, 'quote')
      if (name === 'HorizontalRule' && !showMarkup) line(row.from, 'hr')
      if (name === 'CodeBlock' || name === 'FencedCode' || name === 'Table') {
        const end = doc.lineAt(Math.min(b, to)).number
        for (let i = doc.lineAt(Math.max(a, from)).number; i <= end; i++) {
          line(doc.line(i).from, name === 'Table' ? 'table' : 'fence')
        }
        // When a table is expanded, keep all of its Markdown editable.
        if (name === 'Table') return false
        if (a >= from && a < to) {
          points.push(Decoration.widget({widget: new CopyCode(a), side: -1}).range(a))
        }
      }
      if (name === 'CodeMark' && !showMarkup && node.node.parent?.name === 'FencedCode') {
        // Only shrink hidden delimiters. Empty blocks still need room for the copy button.
        const block = node.node.parent
        if (doc.lineAt(block.to).number > doc.lineAt(block.from).number + 1 &&
            !doc.sliceString(row.from, a).trim()) line(row.from, 'fence-edge')
      }
      if (name === 'Link' && mode !== 'source') {
        const link = inlineTarget(node.node, (start, end) => doc.sliceString(start, end))
        // Several links can share a line. Only expose the one being edited.
        const selected = showMarkup && selection.to >= a && selection.from <= (link?.to ?? b) &&
          (editing || !selection.empty || selection.head !== 0)
        const preview = !selected && fileLink(node.node, link, mode === 'read')
        if (preview) {
          previewLinkEnd = b
          points.push(Decoration.mark({class:'md-link', ...preview}).range(a, b))
          if (link?.to > b) points.push(Decoration.replace({}).range(b, link.to))
        } else mark(a, b, 'link')
      } else if (markClass[name]) mark(a, b, markClass[name])
      const inLink = ['Link', 'Image'].includes(node.node.parent?.name)
      if (punctuation.has(name) || (inLink && ['URL', 'LinkTitle'].includes(name)) ||
          (a < previewLinkEnd && name === 'LinkLabel' && node.node.parent?.name === 'Link')) {
        let z = b
        if (['HeaderMark', 'QuoteMark'].includes(name) && doc.sliceString(b, b + 1) === ' ') z++
        if (showMarkup || z > row.to) mark(a, b, 'syntax')
        else points.push(Decoration.replace({}).range(a, z))
      } else if (!showMarkup && ['TaskMarker', 'ListMark'].includes(name)) {
        const bullet = doc.sliceString(a, b)
        const task = name === 'ListMark' && node.node.nextSibling
        if (task?.name === 'Task' && task.from <= row.to && /^[-+*]$/.test(bullet)) {
          points.push(Decoration.replace({}).range(a, task.from))
        } else if (name === 'TaskMarker' || /^[-+*]$/.test(bullet)) {
          const checked = name === 'TaskMarker' ? bullet !== '[ ]' : null
          points.push(Decoration.replace({widget: new ListMarker(checked)}).range(a, b))
        }
      }
    }})
  }
  return Decoration.set(points, true)
}

const markdownLayout = (mode, images, widths) => [
  tableLayout(mode, {
    imagesChanged, setByService, widths,
    image: (target,view) => new ImagePreview(target, images.get(target.target), null).toDOM(view),
  }),
  inlineLayout(mode, images),
]

const inlineLayout = (mode, images) => ViewPlugin.fromClass(class {
  constructor(view) { this.layout = decorate(view, mode, images) }
  update(update) {
    if (update.docChanged || update.selectionSet) {
      this.editing = !update.transactions.some(tr => tr.annotation(setByService))
    }
    if (update.docChanged || update.selectionSet || update.focusChanged) {
      this.changedAt = update.docChanged && this.editing ? update.state.selection.main.head : undefined
    }
    if (update.docChanged || update.viewportChanged ||
        (mode === 'edit' && (update.selectionSet || update.focusChanged)) ||
        update.transactions.some(tr => tr.annotation(imagesChanged)) ||
        syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.layout = decorate(update.view, mode, images, this.editing, this.changedAt)
    }
  }
}, {decorations: plugin => plugin.layout})

// A separate read-only view keeps navigation out of the active document's
// selection, undo history, save path and Codex working copy.
export function setupFileViewer(load, useWindow = () => false) {
  const editor = document.getElementById('editor')
  const dialog = document.getElementById('fileViewer')
  const body = document.getElementById('fileReader')
  const title = document.getElementById('fileCaption')
  const close = document.getElementById('closeFileViewer')
  const back = document.getElementById('backFile')
  const forward = document.getElementById('forwardFile')
  const past = [], future = []
  let reader, source, generation = 0, loading = false
  function clear() {
    reader?.destroy()
    reader = source = undefined
    body.replaceChildren()
  }
  function discard(entries) {
    for (const entry of entries.splice(0)) {
      entry.reader?.destroy()
      entry.node.remove()
    }
  }
  function updateNavigation() {
    if (!forward) {
      back.hidden = back.disabled = !past.length
      back.title = past.length ? '返回上一级 · ' + past.at(-1).name : ''
      return
    }
    for (const [button,entry,label] of [[back,past.at(-1),'后退'],[forward,future.at(-1),'前进']]) {
      button.disabled = !entry
      button.querySelector('span').textContent = entry?.name ?? ''
      button.title = (entry ? label + '至 ' + entry.name : label) + (button === back ? ' (⌘[)' : ' (⌘])')
    }
  }
  function remember(entries) {
    const node = body.firstElementChild
    if (loading) {
      // Don't put an unfinished request in the forward list.
      loading = false
      node.remove()
      return
    }
    const {scrollTop:top,scrollLeft:left} = reader?.scrollDOM ?? body
    entries.push({node,id:source,name:title.textContent,reader,top,left,snapshot:reader?.scrollSnapshot()})
    // Detaching an iframe destroys its browsing context and consumes its
    // one-use URL. Keep the sandboxed diagram mounted but inaccessible.
    if (node.tagName === 'IFRAME') node.setAttribute('inert','')
    else node.remove()
    reader = source = undefined
  }
  function navigate(from,to) {
    const entry = from.pop()
    if (!entry) return
    generation++
    if (to) remember(to)
    else {
      loading = false
      clear()
    }
    updateNavigation()
    title.textContent = title.title = entry.name
    source = entry.id
    reader = entry.reader
    if (entry.node.isConnected) entry.node.removeAttribute('inert')
    else body.prepend(entry.node)
    const scroller = reader?.scrollDOM ?? body
    scroller.scrollTop = entry.top
    scroller.scrollLeft = entry.left
    // Keep the same line in view even when offscreen lines are remeasured.
    if (reader) reader.dispatch({effects:entry.snapshot})
    const target = reader?.scrollDOM ?? (back.disabled ? forward ?? close : back)
    target.focus({preventScroll:true})
  }
  if (back) {
    back.onclick = () => navigate(past,forward ? future : null)
    if (forward) forward.onclick = () => navigate(future,past)
  }
  function message(text) {
    const note = document.createElement('p')
    note.setAttribute('role','status')
    note.textContent = text
    body.replaceChildren(note)
  }
  function show(file) {
    title.textContent = title.title = file.name
    // Reserve the same space on the first Markdown page and on returning to it.
    if (forward && file.kind === 'markdown') back.parentElement.hidden = false
    body.replaceChildren()
    if (file.kind === 'html') {
      const frame = document.createElement('iframe')
      frame.title = file.name
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.referrerPolicy = 'no-referrer'
      frame.src = file.url
      body.append(frame)
    } else if (file.kind === 'image') {
      const button = document.createElement('button')
      button.className = 'md-image'
      button.title = '单击放大预览'
      const img = document.createElement('img')
      img.alt = file.name
      img.onerror = () => {
        if (body.contains(img)) message('图片加载失败，请检查文件格式。')
      }
      img.src = './image?id=' + encodeURIComponent(file.id)
      button.onclick = e => enlargeImage(img,e)
      button.append(img)
      body.append(button)
    } else {
      source = file.id
      reader = new EditorView({parent:body, state:EditorState.create({doc:file.text, extensions:[
        EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping,
        file.kind === 'markdown' ? [markdownLanguage,markdownLayout('read',new Map(file.images))] : [],
        placeholder('文件为空'),
      ]})})
      reader.scrollDOM.tabIndex = 0
      reader.scrollDOM.setAttribute('role','region')
      reader.scrollDOM.setAttribute('aria-label',file.name)
      reader.scrollDOM.focus({preventScroll:true})
    }
  }
  async function follow(link) {
    const current = ++generation
    const parent = link && body.contains(link) ? source : undefined
    const at = link ? Number(link.dataset.fileAt) : undefined
    const detached = useWindow()
    if (back && parent) {
      discard(future)
      remember(past)
      if (past.length > 32) past.shift().reader.destroy()
      updateNavigation()
    }
    loading = true
    title.textContent = title.title = link?.textContent || '文件预览'
    clear()
    if (!detached) {
      message('正在打开文件…')
      if (!dialog.open) dialog.showModal()
      else (back ?? close)?.focus({preventScroll:true})
    }
    try {
      const file = await load(at,parent,detached)
      if (current !== generation) return
      loading = false
      if (file.opened) return
      if (detached && !dialog.open) dialog.showModal()
      if (dialog.open) show(file)
    } catch (error) {
      if (current !== generation) return
      loading = false
      if (detached && !dialog.open) dialog.showModal()
      if (dialog.open) message(error.message)
    }
  }
  let cancelEdit
  function handleLink(e) {
    const link = e.target.closest('[data-file-at]')
    if (!link || e.defaultPrevented || e.target.closest('.md-image')) return
    const editable = link.hasAttribute('data-edit-at')
    if (e.type === 'keydown') {
      if (!editable || e.isComposing || (e.key !== 'Enter' && e.key !== ' ')) return
    } else if (e.button !== 0) return
    // Handle the gesture before CodeMirror or a table cell reveals Markdown.
    e.preventDefault()
    e.stopPropagation()
    if (e.type === 'mousedown') return
    cancelEdit?.()
    if (!editable) {
      if (e.type === 'click') follow(link)
    } else if (e.type === 'dblclick' || e.key === ' ') {
      follow(link)
    } else {
      const edit = () => {
        const cell = link.closest('.md-table-preview [data-editable]')
        if (cell) {
          const caret = Number(link.dataset.cellCaret)
          cell.click()
          cell.querySelector('textarea')?.setSelectionRange(caret,caret)
          return
        }
        const view = EditorView.findFromDOM(link)
        const anchor = Number(link.dataset.editAt)
        view.dispatch({selection:{anchor}, scrollIntoView:true})
        view.focus()
      }
      if (!e.detail) edit()
      else if (e.detail === 1) cancelEdit = deferEdit(link, edit)
    }
  }
  for (const pane of [editor,body].filter(Boolean)) {
    for (const type of ['mousedown','click','dblclick','keydown']) {
      pane.addEventListener(type,handleLink,true)
    }
  }
  if (close) close.onclick = () => dialog.close()
  dialog.onclose = () => {
    if (dialog.open) return
    generation++
    clear()
    discard(past)
    discard(future)
    if (back) updateNavigation()
    if (!editor) window.webkit?.messageHandlers?.closePreview?.postMessage(null)
  }
  if (!editor) follow()
  return dialog
}

function wrapWith(view, delimiter) {
  const {state} = view
  const {from, to, empty} = state.selection.main
  if (state.readOnly || empty) return false
  const len = delimiter.length
  const wrapped = from >= len && state.sliceDoc(from - len, from) === delimiter &&
    state.sliceDoc(to, to + len) === delimiter
  const shift = wrapped ? -len : len
  view.dispatch({
    changes: wrapped
      ? [{from: from - len, to: from}, {from: to, to: to + len}]
      : [{from, insert: delimiter}, {from: to, insert: delimiter}],
    selection: EditorSelection.single(from + shift, to + shift),
    annotations: isolateHistory.of('full'), scrollIntoView: true,
  })
  view.focus()
  return true
}

// The line being read can be far from the insertion point. Follow text near
// the top of the viewport even when earlier paragraphs wrap differently.
function filePosition(view, cursor, reading = false) {
  const scroller = view.scrollDOM
  const top = Math.max(0, scroller.scrollTop)
  const fallback = {cursor, anchor:0, offset:0, top}
  if (!top || !scroller.clientHeight) return fallback
  try {
    const bounds = scroller.getBoundingClientRect()
    if (reading) {
      for (const image of view.contentDOM.querySelectorAll('.md-image img')) {
        const rect = image.getBoundingClientRect()
        if (!image.naturalWidth || rect.top > bounds.top || rect.bottom <= bounds.top) continue
        const offset = rect.top - bounds.top
        const anchor = view.posAtDOM(image.parentElement)
        return {cursor, anchor, offset, top, imageRatio:-offset / rect.height}
      }
    }
    const anchor = view.posAtCoords({x:bounds.left + bounds.width/2, y:bounds.top + 12})
    const coords = anchor == null ? null : view.coordsAtPos(anchor, 1)
    if (coords) return {cursor, anchor, offset:coords.top - bounds.top, top}
  } catch {
    // WebKit may detach the layout during close. Never block a file save on it.
  }
  return fallback
}

function validPosition(p) {
  return p && Number.isSafeInteger(p.cursor) && p.cursor >= 0 &&
    Number.isSafeInteger(p.anchor) && p.anchor >= 0 &&
    Number.isFinite(p.offset) && Number.isFinite(p.top) && p.top >= 0 &&
    (p.imageRatio === undefined || (Number.isFinite(p.imageRatio) && p.imageRatio >= 0 && p.imageRatio <= 1))
}

// Keep the original character (or point inside an image) through the entire
// resize. Picking a new character after each rewrap would accumulate drift.
function alignFilePosition(view, initial, reading) {
  const {scrollDOM, contentDOM} = view
  const win = scrollDOM.ownerDocument.defaultView
  const controller = new win.AbortController()
  const {signal} = controller
  let mark = initial, pinned = !!initial, tail = 0
  let width = scrollDOM.clientWidth, height = scrollDOM.clientHeight
  const resized = () => width !== scrollDOM.clientWidth || height !== scrollDOM.clientHeight
  function setTail(px) {
    if (tail === px) return
    tail = px
    scrollDOM.style.setProperty('--file-tail', px ? px + 'px' : '')
  }
  const measure = {
    read() {
      if (signal.aborted || !scrollDOM.clientHeight || !mark || !pinned) return
      width = scrollDOM.clientWidth
      height = scrollDOM.clientHeight
      const {anchor, offset} = mark
      const bounds = scrollDOM.getBoundingClientRect()
      const images = Array.from(contentDOM.querySelectorAll('.md-image img'))
      const loading = images.some(img => !img.complete)
      const image = reading ? images.find(img => img.naturalWidth && view.posAtDOM(img.parentElement) === anchor) : null
      const rect = image?.getBoundingClientRect()
      const point = view.coordsAtPos(anchor, 1)
      if (!point && !rect) return
      // Old four-field records are upgraded once the image has a real height.
      const ratio = rect?.height ? (mark.imageRatio ?? -offset / rect.height) : undefined
      const useRatio = ratio >= 0 && ratio <= 1
      const y = useRatio ? rect.top + ratio * rect.height : (point ?? rect).top - offset
      const top = Math.max(0, Math.round(scrollDOM.scrollTop + y - bounds.top))
      // Add only the space needed to keep a late paragraph at the same height.
      const extra = reading && !loading ? Math.min(height, Math.max(0,
        top - (scrollDOM.scrollHeight - height - tail))) : 0
      return {top, extra, loading, ratio:useRatio ? ratio : undefined, rect}
    },
    write(result) {
      if (!result || signal.aborted || !pinned) return
      const {top, extra, loading, ratio, rect} = result
      setTail(extra)
      if (Math.abs(scrollDOM.scrollTop - top) >= 0.5) scrollDOM.scrollTop = top
      if (loading) return
      if (!reading) { controller.abort(); return }
      mark = {...mark, top}
      if (ratio !== undefined) {
        mark.imageRatio = ratio
        mark.offset = -ratio * rect.height
      }
    },
  }
  // Run after CodeMirror's own scroll target. Coalesce simultaneous loads.
  let scheduled = false
  function schedule() {
    if (scheduled || signal.aborted || !pinned || !mark) return
    scheduled = true
    win.requestAnimationFrame(() => {
      scheduled = false
      if (!signal.aborted) view.requestMeasure(measure)
    })
  }
  function resize() {
    if (!reading || !mark) return
    pinned = true
    schedule()
  }
  // Scroll also fires during WebKit reflow and CodeMirror measurement.
  // Release the bookmark on reader input, never on a layout-induced scroll.
  function release(event) {
    if (!reading) { controller.abort(); return }
    if (event.type === 'keydown' && !/^(ArrowUp|ArrowDown|PageUp|PageDown|Home|End| )$/.test(event.key)) return
    width = scrollDOM.clientWidth
    height = scrollDOM.clientHeight
    pinned = false
  }
  function scroll() {
    if (!reading || !scrollDOM.clientHeight) return
    if (resized() && mark) return resize()
    if (pinned) return schedule()
    width = scrollDOM.clientWidth
    height = scrollDOM.clientHeight
    mark = filePosition(view, 0, true)
    if (tail) setTail(Math.max(0, tail - Math.max(0, scrollDOM.scrollHeight - height - mark.top)))
    // The first character sits below the top padding. Keep the padding visible at page start.
    if (!mark.top || (!mark.anchor && !mark.offset && mark.imageRatio === undefined)) mark = null
  }
  for (const event of ['load','error']) contentDOM.addEventListener(event, schedule, {capture:true, signal})
  for (const event of ['wheel','touchstart','pointerdown','keydown','beforeinput']) {
    scrollDOM.addEventListener(event, release, {capture:true, passive:true, signal})
  }
  if (reading) {
    scrollDOM.addEventListener('scroll', scroll, {passive:true, signal})
    // Switching modes can preserve the scroll offset without firing a scroll event.
    if (!initial) win.requestAnimationFrame(() => {
      if (!signal.aborted && !mark && scrollDOM.scrollTop) scroll()
    })
    win.addEventListener('resize', resize, {signal})
    if (win.ResizeObserver) {
      const observer = new win.ResizeObserver(() => { if (resized()) resize() })
      observer.observe(scrollDOM)
      signal.addEventListener('abort', () => observer.disconnect())
    }
  }
  schedule()
  return {
    position(cursor) {
      if (signal.aborted) return null
      return pinned && mark ? {...mark, cursor} : filePosition(view, cursor, reading)
    },
    abort() { controller.abort(); setTail(0) },
  }
}

export function createEditor(parent, initial, onEdit, references, documentId, mode = 'edit', position, comments) {
  let widths = documentWidths(documentId)
  const modes = new Compartment()
  const images = new Map(references)
  function syncImages(entries = []) {
    if (images.size === entries.length && entries.every(([target, id]) => images.get(target) === id)) return false
    images.clear()
    for (const [target, id] of entries) images.set(target, id)
    return true
  }
  const tools = document.getElementById('selectionTools')
  const chats = document.getElementById('draftTools')
  const marks = createChatMarks(parent,comments,at => view.dispatch({effects:EditorView.scrollIntoView(at,{y:'center'})}))
  function readingRange(view) {
    const s = window.getSelection()
    if (mode === 'read' && !chats.hidden && s?.rangeCount === 1 && !s.isCollapsed &&
        view.contentDOM.contains(s.anchorNode) && view.contentDOM.contains(s.focusNode)) return s.getRangeAt(0)
  }
  let dismissed = false
  // Fixed positioning uses viewport coordinates, including in a centered column.
  // Measure after CodeMirror lays out wrapped lines and before writing styles.
  const measureTools = {
    read(view) {
      const {from, to, empty} = view.state.selection.main
      const inTools = tools.contains(document.activeElement)
      const range = readingRange(view)
      if (dismissed || marks.open || view.composing || parent.hidden ||
          (mode === 'read' ? !range : empty || (!inTools && !view.hasFocus))) return null
      const bounds = parent.getBoundingClientRect()
      const rects = range?.getClientRects()
      const start = range ? rects[0] : view.coordsAtPos(from, 1)
      const end = range ? rects[rects.length - 1] : view.coordsAtPos(to, -1)
      const visible = p => p && p.bottom >= bounds.top && p.top <= bounds.bottom
      const first = visible(start) ? start : visible(end) ? end : null
      if (!first && !inTools && (!range && (to < view.viewport.from || from > view.viewport.to) ||
          start?.top > bounds.bottom || end?.bottom < bounds.top)) return null
      if (tools.hidden) return 'measure'
      const width = tools.offsetWidth, height = tools.offsetHeight
      const last = visible(end) ? end : first
      const center = first && Math.abs(first.top - last.top) < 2
        ? (first.left + last.right) / 2 : (bounds.left + bounds.right) / 2
      const left = Math.max(bounds.left + 8, Math.min(center - width / 2, bounds.right - width - 8))
      const above = first && first.top - height - 6
      const below = last && last.bottom + 6
      const top = first && above >= bounds.top ? above :
        last && below + height <= bounds.bottom ? below : bounds.top + 4
      return {left, top}
    },
    write(position, view) {
      if (!position) { tools.hidden = true; return }
      if (position === 'measure') {
        tools.style.visibility = 'hidden'
        tools.hidden = false
        view.requestMeasure(measureTools)
        return
      }
      tools.style.left = position.left + 'px'
      tools.style.top = position.top + 'px'
      tools.style.visibility = ''
    },
  }
  function scheduleTools() {
    view.requestMeasure(measureTools)
    marks.schedule(view)
  }
  function modeExtensions() {
    return [
      EditorState.readOnly.of(mode === 'read'),
      EditorView.editable.of(mode !== 'read'),
      EditorView.contentAttributes.of({
        role: 'textbox', 'aria-label': 'Markdown 正文', 'aria-multiline': 'true',
        'aria-readonly': String(mode === 'read'), spellcheck: 'false', autocapitalize: 'off',
      }),
      markdownLayout(mode, images, widths),
      mode === 'edit' ? keymap.of(markdownKeymap) : [],
      placeholder(mode === 'read' ? '这篇文档还是空的' :
        mode === 'source' ? '输入 Markdown 源码…' : '开始写作…'),
    ]
  }
  function stateFor(doc, head = 0) {
    return EditorState.create({doc, selection: {anchor: head}, extensions: [
      markdownLanguage, modes.of(modeExtensions()), history(), widthHistory(widths), EditorView.lineWrapping,
      keymap.of([
        {key: 'Mod-b', run: v => wrapWith(v, '**')},
        {key: 'Mod-i', run: v => wrapWith(v, '*')},
        ...defaultKeymap, ...historyKeymap,
      ]),
      EditorView.updateListener.of(update => {
        if (update.docChanged) marks.map(update)
        if (update.docChanged && !update.transactions.some(tr => tr.annotation(setByService))) {
          onEdit(update.state.doc.toString())
        }
        if (update.selectionSet || update.docChanged) dismissed = false
        if (update.focusChanged || update.selectionSet || update.docChanged || update.geometryChanged || update.viewportChanged) scheduleTools()
      }),
    ]})
  }
  if (!validPosition(position)) position = null
  // CodeMirror counts each line break as one character. A shortened file
  // must not leave the selection outside the document or inside a surrogate pair.
  const text = position ? initial.replace(/\r\n?/g, '\n') : initial
  let caret = Math.min(position?.cursor ?? 0, text.length)
  if (caret && /[\uDC00-\uDFFF]/.test(text.charAt(caret))) caret--
  const state = stateFor(text, caret)
  const scrollTo = position?.top && (position.anchor || position.offset)
    ? EditorView.scrollIntoView(Math.min(position.anchor, state.doc.length),
        {y:'start', yMargin:position.offset})
    : undefined
  const view = new EditorView({parent, state, scrollTo})
  const inFiles = parent.ownerDocument.body.classList.contains('files-window')
  function trackPosition(initial) {
    const reading = inFiles && mode === 'read'
    return reading || initial ? alignFilePosition(view, initial, reading) : null
  }
  let alignment = trackPosition(scrollTo && position.anchor <= state.doc.length ? position : null)
  if (position?.top && !scrollTo) view.scrollDOM.scrollTop = position.top
  function syncModeAttributes() {
    parent.dataset.mode = mode
    for (const button of tools.querySelectorAll('[data-wrap]')) button.hidden = mode === 'read'
    // In read mode let the browser scroll the viewport with Page Up/Down,
    // Home and End instead of moving CodeMirror's saved insertion point.
    view.scrollDOM.tabIndex = mode === 'read' ? 0 : -1
    if (mode === 'read') {
      view.scrollDOM.setAttribute('role', 'region')
      view.scrollDOM.setAttribute('aria-label', '阅读文档')
    } else {
      view.scrollDOM.removeAttribute('role')
      view.scrollDOM.removeAttribute('aria-label')
    }
  }
  syncModeAttributes()
  view.scrollDOM.addEventListener('scroll', scheduleTools, {passive: true})
  window.addEventListener('resize', scheduleTools)
  document.addEventListener('selectionchange', () => {
    if (mode !== 'read') return
    dismissed = false
    scheduleTools()
  })
  tools.addEventListener('focusout', scheduleTools)
  tools.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    view.focus()
    dismissed = true
    tools.hidden = true
  })
  tools.addEventListener('mousedown', event => event.preventDefault())
  tools.addEventListener('click', event => {
    const btn = event.target.closest('button')
    if (!btn || parent.hidden || view.composing) return
    if (btn.dataset.wrap && mode !== 'read') return wrapWith(view, btn.dataset.wrap)
    if (chats.hidden || !btn.hasAttribute('data-comment')) return
    let {from,to} = view.state.selection.main
    const range = readingRange(view)
    if (mode === 'read' && !range) return
    if (range) {
      const cell = tableCommentSelection(view,range)
      if (cell === null) {
        comments.inform('请在同一个单元格内选中文字，跨格评论请切换到源码模式。')
        return
      }
      from = cell?.from ?? view.posAtDOM(range.startContainer,range.startOffset)
      to = cell?.to ?? view.posAtDOM(range.endContainer,range.endOffset)
    }
    const text = range ? window.getSelection().toString() : view.state.sliceDoc(from,to)
    if (text?.trim() && !marks.pending) {
      dismissed = true
      tools.hidden = true
      marks.add(view,text,from,to,range)
    }
  })
  return {
    comments:marks,
    setComments(id,data,currentId,sourceName) {
      marks.sync(view,id,data,currentId,sourceName)
      const enabled=!!id
      if (chats.hidden === enabled) {
        chats.hidden = !enabled
        scheduleTools()
      }
    },
    get mode() { return mode },
    position() {
      // A second file switch can happen while WebKit is still loading images.
      // Do not save the temporarily clamped scroll position over the original.
      // Selecting text to copy in reading mode must not lose the editing caret.
      const cursor = mode === 'read' ? Math.min(caret, view.state.doc.length) : view.state.selection.main.head
      return alignment?.position(cursor) ?? filePosition(view, cursor)
    },
    get composing() { return view.composing || !!parent.querySelector('.md-table-preview textarea[data-composing]') },
    focus() {
      if (mode === 'read') view.scrollDOM.focus({preventScroll: true})
      else view.focus()
      view.requestMeasure()
    },
    show(visible) {
      if (!visible) marks.hide()
      parent.hidden = !visible
      tools.hidden = true
      marks.schedule(view)
    },
    measure() { view.requestMeasure() },
    setImages(entries) {
      if (syncImages(entries)) view.dispatch({annotations: imagesChanged.of(true)})
    },
    replaceDocument(text, entries, id) {
      marks.clear()
      alignment?.abort()
      // Identical documents still require separate selections and undo history.
      const viewer = document.getElementById('imageViewer')
      if (viewer.open) viewer.close()
      tools.hidden = true
      syncImages(entries)
      widths = documentWidths(id)
      caret = 0
      view.setState(stateFor(text))
      view.scrollDOM.scrollTop = 0
      alignment = trackPosition()
      view.requestMeasure()
    },
    setMode(next) {
      alignment?.abort()
      if (mode !== 'read') caret = view.state.selection.main.head
      mode = next
      syncModeAttributes()
      dismissed = false
      // A visible URL can add wrapped lines above the viewport. Anchor the
      // current paragraph instead of carrying a pixel offset across modes.
      view.dispatch({effects: [view.scrollSnapshot(), modes.reconfigure(modeExtensions())]})
      alignment = trackPosition()
      scheduleTools()
      this.focus()
    },
    // External reloads start a new undo history. Accepted edits are ordinary
    // isolated undo steps, independent of the most recent typing group.
    apply(text, accepted = false) {
      alignment?.abort()
      const scroll = view.scrollDOM.scrollTop
      if (accepted) {
        view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: text},
          annotations: [setByService.of(true), isolateHistory.of('full')]})
      } else {
        view.setState(stateFor(text, Math.min(text.length, view.state.selection.main.head)))
      }
      marks.relocate(view)
      view.scrollDOM.scrollTop = scroll
      alignment = trackPosition()
    },
  }
}
