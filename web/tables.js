import {Decoration, EditorView, StateEffect, StateField, WidgetType, historyKeymap, isolateHistory, syntaxTree} from './vendor.js'
import {inlineTarget, fileLink} from './images.js'
import {openTableMenu, closeTableMenu} from './tablemenu.js'
import {attachWidths, tableKey, tableSizing} from './tablewidths.js'
import {attachOrder, destroyOrder} from './tableorder.js'

// TableCell nodes omit empty cells. Advance on the parser's delimiters so
// escaped pipes and optional outer pipes never shift subsequent columns.
function cells(row, columns) {
  const result = []
  let start = row.from, content
  for (let child = row.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableCell') content = child
    if (child.name !== 'TableDelimiter') continue
    if (child.from !== row.from) {
      const empty = Math.min(start + 1, child.from)
      result.push({content, from:content?.from ?? empty, to:content?.to ?? empty,
        pad:!content && child.from - start === 1})
    }
    start = child.to
    content = null
  }
  if (content) result.push({content, from:content.from, to:content.to})
  return Array.from({length: columns}, (_, i) =>
    result[i] ?? {from:row.to, to:row.to, missing:i - result.length})
}

const tags = {StrongEmphasis:'strong', Emphasis:'em', Strikethrough:'s', InlineCode:'code'}
const hidden = new Set(['EmphasisMark','StrikethroughMark','LinkMark','CodeMark'])

// CodeMirror sees the entire table as a single replacement widget. Keep the
// source bounds of its visible text, including the escape in a rendered pipe.
const cellRuns = new WeakMap()
function renderCell(cell, content, ctx) {
  const runs = []
  inline(cell,content,{...ctx,runs})
  cellRuns.set(cell,{from:content.from,runs})
}

function literal(parent, ctx, from, to, escaped = false) {
  if (from >= to) return
  const node = document.createTextNode(ctx.slice(from + Number(escaped),to))
  parent.append(node)
  ctx.runs.push({node,from,to})
}

export function tableCommentSelection(view, range) {
  const cellOf = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('td,th')
  const cell = cellOf(range.startContainer)
  if (!cell) {
    // A selection can also begin and end in paragraphs on either side of a table.
    for (const root of view.contentDOM.querySelectorAll('.md-table-preview')) {
      if (range.intersectsNode(root)) return null
    }
    return
  }
  if (cell !== cellOf(range.endContainer)) return null
  let from, to
  for (const run of cellRuns.get(cell)?.runs ?? []) {
    if (!range.intersectsNode(run.node)) continue
    const start = range.startContainer === run.node ? range.startOffset : 0
    const end = range.endContainer === run.node ? range.endOffset : run.node.length
    if (start >= end) continue
    from ??= run.from + start
    to = run.to - (run.node.length - end)
  }
  return from < to ? {from,to} : null
}

export function tableCommentRange(view, from, to) {
  const block = view.lineBlockAt(from)
  if (!(block.widget instanceof TablePreview)) return
  let row = syntaxTree(view.state).resolveInner(from,1)
  while (row && row.name !== 'TableRow' && row.name !== 'TableHeader') row = row.parent
  if (!row || to > row.to) return null
  const root = view.contentDOM.querySelector('.md-table-preview[data-table-at="' + block.from + '"]')
  // The Markdown separator line is absent from the rendered table.
  const line = view.state.doc.lineAt(from).number - view.state.doc.lineAt(block.from).number
  const columns = root?.querySelector('table').rows[line ? line-1 : 0]?.cells
  if (!columns) return null
  const ranges = cells(row,columns.length)
  const index = ranges.findIndex(cell => cell.from <= from && to <= cell.to)
  const rendered = cellRuns.get(columns[index])
  if (!rendered) return null
  // Editing a prior cell can move the source while this DOM stays in place.
  const delta = ranges[index].from - rendered.from
  from -= delta
  to -= delta
  const a = rendered.runs.find(r => r.from <= from && from < r.to)
  const b = rendered.runs.find(r => r.from < to && to <= r.to)
  if (!a || !b) return null
  const range = document.createRange()
  range.setStart(a.node,from - a.from)
  range.setEnd(b.node,b.node.length - (b.to - to))
  return range
}

// Build only known inline elements. Raw HTML stays text, and links and
// images use the same local preview routes as the rest of the document.
function inline(parent, node, ctx, end = node.to) {
  const {slice, read, image} = ctx
  let pos = node.from
  for (let part = node.firstChild; part; part = part.nextSibling) {
    if (part.from >= end) break
    if (part.from < pos) continue
    if (part.from > pos) literal(parent,ctx,pos,part.from)
    pos = part.to
    if (hidden.has(part.name)) continue
    if (part.name === 'Image' || part.name === 'Link') {
      const target = inlineTarget(part, (a, b) => slice(a, Math.min(b, node.to)))
      if (target) pos = target.to
      if (part.name === 'Image' && target) {
        parent.append(image(target))
        continue
      }
      const preview = part.name === 'Link' && fileLink(part, target, read)
      const label = document.createElement(preview?.tagName || 'span')
      label.className = 'md-link'
      if (preview) {
        for (const [name,value] of Object.entries(preview.attributes)) label.setAttribute(name,value)
        if (!read) {
          let cell = node
          while (cell.parent && cell.name !== 'TableCell') cell = cell.parent
          label.dataset.cellCaret = cellText(slice(cell.from, Number(label.dataset.editAt))).length
        }
      }
      // Only render the label. URLs outside a link remain ordinary text.
      inline(label, part, ctx, part.getChildren('LinkMark')[1]?.from)
      parent.append(label)
    } else if (Object.hasOwn(tags,part.name)) {
      const el = document.createElement(tags[part.name])
      if (part.name === 'InlineCode') {
        el.className = 'md-code'
        const start = part.firstChild.to, end = part.lastChild.from
        let at = start
        for (const match of slice(start,end).matchAll(/\\\|/g)) {
          const pipe = start + match.index
          literal(el,ctx,at,pipe)
          literal(el,ctx,pipe,pipe+2,true)
          at = pipe+2
        }
        literal(el,ctx,at,end)
      } else inline(el, part, ctx)
      parent.append(el)
    } else {
      const text = slice(part.from, part.to)
      if (part.name === 'HTMLTag' && /^<br\s*\/?>$/i.test(text)) parent.append(document.createElement('br'))
      else literal(parent,ctx,part.from,part.to,part.name === 'Escape')
    }
  }
  if (pos < end) literal(parent,ctx,pos,end)
}

// Only the edited cell is replaced. Keep the author's whitespace and the
// optional outer pipes, including when a row has fewer cells than its header.
function cellRange(row, columns, index) {
  const {from, to, missing, pad} = cells(row,columns)[index]
  const first = index === 0 && row.firstChild?.name !== 'TableDelimiter'
  const last = index === columns - 1 && row.lastChild?.name !== 'TableDelimiter'
  function encode(value) {
    // Lezer treats a pipe as literal after an odd number of backslashes.
    let text = value.replace(/\n/g,'<br>')
      .replace(/(\\*)\|/g, (_,slashes) => '\\'.repeat(2 * slashes.length + 1) + '|')
    if (missing !== undefined) {
      if (!text.trim()) return ''
      const pipes = missing + Number(row.lastChild?.name !== 'TableDelimiter')
      return ' ' + '| '.repeat(pipes) + text + ' |'
    }
    // Without these pipes clearing the first/last cell would merge columns.
    if (first && (!text || /^(?:\s|[>#]|[-+*]\s|\d+[.)]\s|~~~|```)/.test(text))) text = '| ' + text
    if (last && !text.trim()) text += ' |'
    if (pad || /\\$/.test(text)) text += ' '
    return text
  }
  return {from, to, encode}
}

const editing = new WeakMap()

function cellText(raw) {
  return raw.replace(/(\\+)\|/g, (_,slashes) => '\\'.repeat((slashes.length - 1) / 2) + '|')
    .replace(/<br\s*\/?>/gi,'\n')
}

function editCell(view, root, ctx, cell, event) {
  if (cell.querySelector('textarea')) return
  root.querySelector('textarea')?.blur()
  const table = cell.closest('table')
  const rowIndex = cell.parentElement.rowIndex, column = cell.cellIndex
  const originalKey = ctx.key
  const columns = table.rows[0].cells.length
  const row = () => rowIndex ? ctx.node.getChildren('TableRow')[rowIndex - 1] : ctx.node.getChild('TableHeader')
  const range = cellRange(row(),columns,column)
  const raw = ctx.slice(range.from,range.to)
  const initial = cellText(raw)
  const field = document.createElement('textarea')
  field.rows = 1
  field.value = initial
  field.setAttribute('aria-label', '第 ' + (rowIndex + 1) + ' 行，第 ' + (column + 1) + ' 列')
  field.setAttribute('aria-keyshortcuts','Enter Shift+Enter Escape Tab Shift+Tab')
  field.spellcheck = false
  const mirror = document.createElement('span')
  mirror.setAttribute('aria-hidden','true')
  mirror.className = 'md-cell-size'
  // Place the caret under the pointer for plain text. Tab selects the
  // destination value so that typing replaces it, like a spreadsheet.
  const point = event?.detail && document.caretPositionFromPoint?.(event.clientX,event.clientY)
  const caret = point?.offsetNode === cell.firstChild && cell.firstChild?.textContent === initial
    ? point.offset : initial.length
  let current = raw
  function input() {
    mirror.textContent = field.value + '\u200b'
    view.requestMeasure()
    if (field.dataset.composing || !field.isConnected || editing.get(root) !== ctx) return
    const next = field.value === initial ? raw : range.encode(field.value)
    if (next === current) return
    const from = range.from
    ctx.writing = true
    try {
      view.dispatch({
        changes:{from, to:from + current.length, insert:next},
        userEvent:'input.type.cell',
        annotations:current === raw ? isolateHistory.of('before') : [],
      })
      current = next
    } finally { ctx.writing = false }
  }
  function commitComposition() {
    delete field.dataset.composing
    input()
  }
  field.addEventListener('compositionstart', () => { field.dataset.composing = 'true' })
  field.addEventListener('compositionend', commitComposition)
  field.oninput = input
  field.onblur = () => {
    if (field.dataset.composing) commitComposition()
    editing.delete(root)
    if (!field.isConnected) return
    if (rowIndex === 0 && originalKey !== ctx.key && tableSizing(root)?.widths) tableSizing(root).save()
    const {content} = cells(row(),columns)[column]
    cell.replaceChildren()
    if (content) renderCell(cell,content,ctx)
    tableSizing(root)?.refresh()
    view.requestMeasure()
  }
  field.onkeydown = e => {
    if (e.isComposing || field.dataset.composing || e.keyCode === 229) return
    if (e.key === 'Tab') {
      const index = rowIndex * columns + column + (e.shiftKey ? -1 : 1)
      const next = table.rows[Math.floor(index / columns)]?.cells[index % columns]
      if (!next) return
      e.preventDefault()
      editCell(view,root,ctx,next)
    } else if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      field.setRangeText('\n', field.selectionStart, field.selectionEnd, 'end')
      input()
    } else if (e.key === 'Escape' || e.key === 'Enter') {
      e.preventDefault()
      field.blur()
      root.focus({preventScroll:true})
    }
  }
  editing.set(root,ctx)
  mirror.textContent = initial + '\u200b'
  // Center the input with its measured text even when a neighbor wraps.
  const editor = document.createElement('span')
  editor.className = 'md-cell-editor'
  editor.append(mirror,field)
  cellRuns.delete(cell)
  cell.replaceChildren(editor)
  field.focus({preventScroll:true})
  if (event) field.setSelectionRange(caret,caret)
  else field.select()
  cell.scrollIntoView?.({block:'nearest',inline:'nearest'})
}

const finish = StateEffect.define()

class TablePreview extends WidgetType {
  constructor(node, read, image, text, widths, key) {
    super()
    this.node = node
    this.read = read
    this.image = image
    this.text = text
    this.widths = widths
    this.key = key
  }
  eq(other) {
    // Keep a wide table's scroll position when typing in another paragraph.
    // A moved table needs fresh cell offsets, and image IDs can be refreshed.
    return this.read === other.read && this.key === other.key && this.widths === other.widths &&
      this.node.from === other.node.from &&
      this.text === other.text && !this.text.includes('![')
  }
  updateDOM(root, view, previous) {
    // Let CodeMirror reparse every change without replacing the focused
    // textarea or interrupting a Chinese input method.
    const ctx = editing.get(root)
    if (!ctx || this.read || this.node.from !== previous.node.from ||
        (!ctx.writing && this.text !== previous.text)) return false
    // The other cells keep their DOM while a cell is typed in. Keep their
    // link offsets aligned with the Markdown that will be saved.
    const delta = this.node.to - ctx.node.to
    const field = root.querySelector('textarea')
    if (delta && field) for (const link of root.querySelectorAll('[data-edit-at]')) {
      if (!(field.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING)) continue
      link.dataset.fileAt = Number(link.dataset.fileAt) + delta
      link.dataset.editAt = Number(link.dataset.editAt) + delta
    }
    ctx.node = this.node
    ctx.key = this.key
    return true
  }
  toDOM(view) {
    const {node, read, image} = this
    const slice = (a,b) => view.state.sliceDoc(a,b)
    const separator = node.getChild('TableDelimiter')
    const align = slice(separator.from,separator.to).trim().replace(/^\||\|$/g,'').split('|').map(s => {
      const col = s.trim()
      return col.endsWith(':') ? (col.startsWith(':') ? 'center' : 'right') : 'left'
    })
    const root = document.createElement('div')
    root.className = 'md-table-preview'
    root.dataset.tableAt = node.from
    const scroll = document.createElement('div')
    scroll.className = 'md-table-scroll'
    const region = read ? scroll : root
    region.tabIndex = 0
    region.setAttribute('role','region')
    region.setAttribute('aria-label', read ? '表格' : '表格，按回车编辑单元格，按 Tab 切换')
    const table = document.createElement('table')
    scroll.append(table)
    root.append(scroll)
    const head = table.createTHead(), body = table.createTBody()
    const ctx = {node, slice, read, align, widths:this.widths, key:this.key, image: target => image(target, view)}
    for (let line = node.firstChild; line; line = line.nextSibling) {
      const header = line.name === 'TableHeader'
      if (!header && line.name !== 'TableRow') continue
      const row = (header ? head : body).insertRow()
      cells(line,align.length).forEach(({content}, i) => {
        const cell = document.createElement(header ? 'th' : 'td')
        if (header) cell.scope = 'col'
        if (!read) cell.dataset.editable = ''
        cell.style.textAlign = header ? 'center' : align[i]
        if (content) renderCell(cell,content,ctx)
        row.append(cell)
      })
    }
    attachWidths(view,root,ctx)
    if (!read) {
      attachOrder(view,root,ctx)
      root.setAttribute('aria-keyshortcuts','Enter Shift+F10')
      root.oncontextmenu = e => openTableMenu(view,root,ctx,e)
      // The browser would otherwise move the editor's native selection to
      // the edge of this non-editable block before the click lands.
      root.onmousedown = e => {
        if (e.button === 0 && !e.target.closest('textarea') && e.target.closest('[data-editable]')) e.preventDefault()
      }
      root.onclick = e => {
        if (e.ctrlKey || e.button !== 0) return
        const cell = e.target.closest('[data-editable]')
        if (cell && !e.defaultPrevented) editCell(view,root,ctx,cell,e)
      }
      root.onkeydown = e => {
        if (e.isComposing || e.keyCode === 229 || e.target.dataset.composing) return
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) return openTableMenu(view,root,ctx,e)
        // Textareas normally have their own undo stack. Keep edits in the
        // document history, even after Enter has moved focus to the table.
        const key = e.key.toLowerCase()
        if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === 'z' || key === 'y')) {
          e.preventDefault()
          const redo = e.shiftKey || key === 'y'
          view.focus()
          historyKeymap.find(binding => binding.key === (redo ? 'Mod-y' : 'Mod-z')).run(view)
          return
        }
        if (e.target !== root || e.key !== 'Enter') return
        e.preventDefault()
        editCell(view,root,ctx,head.rows[0].cells[0])
      }
    }
    return root
  }
  destroy(root) {
    destroyOrder(root)
    tableSizing(root)?.destroy()
    closeTableMenu(root)
    editing.delete(root)
    for (const img of root.querySelectorAll('img')) img.onerror = img.onload = null
  }
}

// Multi-line replacements must come from editor state, before CodeMirror
// computes the viewport. Keep the document and its undo history untouched.
export function tableLayout(mode, {image, imagesChanged, setByService, widths}) {
  if (mode === 'source') return []
  const read = mode === 'read'
  function collect(state) {
    const ranges = []
    const occurrences = new Map()
    syntaxTree(state).iterate({enter(ref) {
      if (ref.name !== 'Table') return ref.type.is('Block') || ref.name === 'Document'
      const header = ref.node.getChild('TableHeader')
      const key = tableKey(state.sliceDoc(header.from,header.to), occurrences)
      const widget = new TablePreview(ref.node,read,image,state.sliceDoc(ref.from,ref.to),widths,key)
      ranges.push(Decoration.replace({block:true,widget}).range(ref.from,ref.to))
      return false
    }})
    return ranges
  }
  function layout(ranges, selection) {
    const active = selection && ranges.find(r => r.from <= selection.head && selection.head <= r.to)
    const visible = active ? ranges.filter(r => r !== active) : ranges
    return {ranges, active, decorations:Decoration.set(visible)}
  }
  const field = StateField.define({
    create: state => layout(collect(state)),
    update(value, tr) {
      const refresh = tr.docChanged || tr.annotation(imagesChanged) ||
        syntaxTree(tr.startState) !== syntaxTree(tr.state)
      const close = tr.annotation(setByService) || tr.effects.some(e => e.is(finish)) ||
        (!value.active && tr.isUserEvent('input.paste'))
      if (!refresh && (read || (!tr.selection && !close))) return value
      const ranges = refresh ? collect(tr.state) : value.ranges
      // Only keep source visible while typing a new Markdown table by hand.
      const typing = tr.isUserEvent('input.type') && !tr.isUserEvent('input.type.cell')
      const source = !read && !close && (typing || value.active)
      return layout(ranges, source && tr.state.selection.main)
    },
    provide: f => EditorView.decorations.from(f, value => value.decorations),
  })
  return [field, read ? [] : [
    EditorView.focusChangeEffect.of((state,focused) => !focused && state.field(field).active ? finish.of(null) : null),
    EditorView.domEventHandlers({keydown(e,view) {
      if (e.key !== 'Escape' || e.isComposing || !view.state.field(field).active) return false
      view.dispatch({effects:finish.of(null)})
      return true
    }}),
  ]]
}
