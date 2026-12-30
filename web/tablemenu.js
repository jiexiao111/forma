import {isolateHistory} from './vendor.js'
import {tableSizing, widthSwap} from './tablewidths.js'

// Change the parsed source, never the cell's rendered text. In particular,
// an escaped pipe in inline code or a link is not a column boundary.
function splitColumns(doc, line) {
  const {from, to} = line
  const divider = line.name === 'TableDelimiter'
  const parts = []
  if (divider) parts.push(...doc.sliceString(from,to).split('|'))
  else {
    let at = from
    for (const pipe of line.getChildren('TableDelimiter')) {
      parts.push(doc.sliceString(at,pipe.from))
      at = pipe.to
    }
    parts.push(doc.sliceString(at,to))
  }
  const leading = parts[0] === ''
  if (leading) parts.shift()
  // Only ASCII spaces and tabs are padding. Keep ideographic spaces in cells.
  const trailing = parts.length && /^[ \t]*$/.test(parts.at(-1)) ? parts.pop() : undefined
  return {parts,leading,trailing}
}

function replaceColumns({from,to}, {parts,leading,trailing}) {
  // Single-column tables and empty edge cells require outer delimiters.
  const left = leading || parts.length === 1 || /^[ \t]*$/.test(parts[0])
  const right = trailing !== undefined || parts.length === 1 || /^[ \t]*$/.test(parts.at(-1))
  const text = parts.map((s,i) => {
    // A former last cell may now precede a pipe. Don't let it escape that pipe.
    if ((right || i < parts.length - 1) && s.endsWith('\\') && s.match(/\\+$/)[0].length % 2) return s + ' '
    return s
  }).join('|')
  return {from, to, insert:(left ? '|' : '') + text + (right ? '|' + (trailing ?? '') : '')}
}

function columnChange(doc, line, width, index, remove) {
  const source = splitColumns(doc,line)
  const {parts} = source
  // Short rows have implicit empty cells. Retain any extra source cells too.
  while (parts.length < width) parts.push('  ')
  if (remove) parts.splice(index,1)
  else parts.splice(index,0,line.name === 'TableDelimiter' ? ' --- ' : '  ')
  if (index === 0) source.leading = true
  if (index === width) source.trailing ??= ''
  return replaceColumns(line,source)
}

function move(items, from, to) {
  const [item] = items.splice(from,1)
  items.splice(to,0,item)
}

function moveColumn(doc, line, from, to) {
  const source = splitColumns(doc,line)
  const {parts} = source
  const count = parts.length
  while (parts.length <= Math.max(from,to)) parts.push('  ')
  // Keep padding at each position, e.g. "A | B | C" becomes "C | A | B".
  const values = parts.map(part => part.match(/[^ \t](?:.*[^ \t])?/s)?.[0] ?? '')
  const moved = values.slice()
  move(moved,from,to)
  if (moved.every((item,i) => values[i] === item)) return
  for (let i = Math.min(from,to); i <= Math.max(from,to); i++) {
    const raw = parts[i]
    if (!values[i] && raw === ' ' && moved[i] && i > 0 && i < parts.length - 1) {
      parts[i] = ' ' + moved[i] + ' '
      continue
    }
    const start = values[i] ? raw.indexOf(values[i]) : Math.floor(raw.length / 2)
    parts[i] = raw.slice(0,start) + moved[i] + raw.slice(start + values[i].length)
  }
  while (parts.length > count && /^[ \t]*$/.test(parts.at(-1))) parts.pop()
  // An unframed cell moved to the start could otherwise open a new Markdown block.
  if (/^(?:[><]|#{1,6}(?:\s|$)|(?:[-+*]|\d+[.)])(?:\s|$)|~~~|```|\[.+\]:)/.test(parts[0])) source.leading = true
  return replaceColumns(line,source)
}

function applyChange(view, root, node, changes, widths) {
  const scroll = root.querySelector('.md-table-scroll').scrollLeft
  const sameHeader = widths && changes.every(change => change.from !== node.from)
  const layout = tableSizing(root)
  const effects = sameHeader ? widthSwap.of({key:layout.key,before:layout.widths,after:widths}) : []
  view.dispatch({changes, effects, userEvent:'input.table', annotations:isolateHistory.of('full')})
  const next = view.contentDOM.querySelector('.md-table-preview[data-table-at="' + node.from + '"]')
  if (!next) return view.focus()
  if (widths && !sameHeader) tableSizing(next)?.set(widths)
  next.querySelector('.md-table-scroll').scrollLeft = scroll
  next.focus({preventScroll:true})
  return next
}

// Both axes are zero-based. Row indices exclude the fixed Markdown header.
export function moveTableItem(view, root, node, axis, from, to) {
  if (view.state.readOnly || !root.isConnected || root.querySelector('[data-composing]') ||
      !Number.isInteger(from) || !Number.isInteger(to) || from === to || from < 0 || to < 0) return root
  const {doc} = view.state
  const rows = node.getChildren('TableRow')
  const table = root.querySelector('table')
  const length = axis === 'row' ? rows.length : axis === 'column' ? table.rows[0].cells.length : 0
  if (from >= length || to >= length || table.rows.length !== rows.length + 1) return root
  let changes, widths
  if (axis === 'row') {
    // Replace only row contents. Quote markers and list indentation stay in place.
    const first = Math.min(from,to)
    const range = rows.slice(first,Math.max(from,to) + 1)
    const text = range.map(row => doc.sliceString(row.from,row.to))
    move(text,from - first,to - first)
    changes = range.map(({from,to},i) => ({from,to,insert:text[i]}))
  } else {
    const lines = [node.getChild('TableHeader'),node.getChild('TableDelimiter'),...rows]
    changes = lines.map(line => moveColumn(doc,line,from,to))
    widths = tableSizing(root)?.widths?.slice()
    if (widths) move(widths,from,to)
  }
  changes = changes.filter(change => change && doc.sliceString(change.from,change.to) !== change.insert)
  if (changes.length || widths?.some((w,i) => w !== tableSizing(root).widths[i])) {
    return applyChange(view,root,node,changes,widths)
  }
  return root
}

function alignColumn(view, root, {node, align}, cell, alignment) {
  if (align[cell.cellIndex] === alignment) return root.focus({preventScroll:true})
  // Only edit the marker, preserving the author's dash count, padding and optional outer pipes.
  const divider = node.getChild('TableDelimiter')
  const line = view.state.sliceDoc(divider.from,divider.to)
  const marker = [...line.matchAll(/:?(-+):?/g)][cell.cellIndex]
  if (!marker) return
  const from = divider.from + marker.index
  const insert = (alignment === 'right' ? '' : ':') + marker[1] + (alignment === 'left' ? '' : ':')
  applyChange(view,root,node,{from,to:from + marker[0].length,insert})
}

function changeTable(view, root, node, cell, axis, direction) {
  const {doc} = view.state
  const width = cell.closest('table').rows[0].cells.length
  const row = cell.parentElement.rowIndex, col = cell.cellIndex
  const divider = node.getChild('TableDelimiter')
  const body = node.getChildren('TableRow')
  const remove = direction === 0
  const after = direction === 1
  let changes
  if (axis === 'row') {
    if (!row && !after) return
    const source = row ? body[row - 1] : divider
    const line = doc.lineAt(source.from)
    if (remove) changes = {from:line.from - 1, to:line.to}
    else {
      // Repeat the indentation or quote prefix, never the header's list marker.
      const blank = doc.sliceString(line.from,source.from) + '|' + '  |'.repeat(width)
      changes = after ? {from:line.to, insert:'\n' + blank} : {from:line.from, insert:blank + '\n'}
    }
  } else {
    if (remove && width === 1) return
    changes = [node.getChild('TableHeader'),divider,...body].map(line =>
      columnChange(doc,line,width,col + Number(after),remove))
  }

  const widths = axis === 'column' && tableSizing(root)?.widths?.slice()
  if (widths) {
    if (remove) widths.splice(col,1)
    else widths.splice(col + Number(after),0,widths[col])
  }
  const next = applyChange(view,root,node,changes,widths)
  if (next && !remove) {
    const r = row + Number(axis === 'row' && after)
    const c = col + Number(axis === 'column' && after)
    next.querySelector('table').rows[r]?.cells[c]?.click()
  }
}

const actions = [
  ['在上方插入行','row',-1,'M2 11h16v6H2zM7 5h6M10 2v6'],
  ['在下方插入行','row',1,'M2 3h16v6H2zM7 15h6M10 12v6'],
  ['在左侧插入列','column',-1,'M11 2h6v16h-6zM2 10h6M5 7v6'],
  ['在右侧插入列','column',1,'M3 2h6v16H3zM12 10h6M15 7v6'],
  ['删除行','row',0,'M2 6h16v8H2zM7 10h6'],
  ['删除列','column',0,'M5 2h10v16H5zM8 10h4'],
]

const alignments = [
  ['左对齐','left','M3 4h14M3 8h9M3 12h14M3 16h9'],
  ['居中','center','M3 4h14M6 8h8M3 12h14M6 16h8'],
  ['右对齐','right','M3 4h14M8 8h9M3 12h14M8 16h9'],
]

const menus = new WeakMap()

export function closeTableMenu(root) {
  menus.get(root)?.()
}

export function openTableMenu(view, root, ctx, e) {
  const cell = e.target === root && e.type === 'keydown' ? root.querySelector('th') : e.target.closest('[data-editable]')
  if (!cell || view.state.readOnly || root.querySelector('[data-composing]')) return
  e.preventDefault()
  closeTableMenu(root)
  const doc = view.state.doc
  const header = cell.tagName === 'TH'
  const onlyColumn = cell.parentElement.cells.length === 1
  const menu = document.createElement('div')
  menu.className = 'md-table-menu'
  menu.setAttribute('role','menu')
  menu.setAttribute('aria-label','表格行列操作')
  const controller = new window.AbortController()
  const listen = (target,type,fn) => target.addEventListener(type,fn,{capture:true,signal:controller.signal})
  function close() {
    controller.abort()
    menus.delete(root)
    cell.classList.remove('md-cell-target')
    menu.remove()
  }
  menus.set(root,close)
  function menuButton(label, path, run) {
    const button = document.createElement('button')
    button.type = 'button'
    button.tabIndex = -1
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
    svg.setAttribute('viewBox','0 0 20 20')
    svg.setAttribute('aria-hidden','true')
    const icon = document.createElementNS(svg.namespaceURI,'path')
    icon.setAttribute('d',path)
    svg.append(icon)
    button.append(svg,label)
    button.onclick = () => {
      close()
      if (!root.isConnected || view.state.readOnly || doc !== view.state.doc) return
      run()
    }
    return button
  }
  for (const [label,axis,direction,path] of actions) {
    const button = menuButton(label,path,() => changeTable(view,root,ctx.node,cell,axis,direction))
    button.setAttribute('role','menuitem')
    if (!direction) button.className = 'md-table-delete'
    if (axis === 'row' && header && direction !== 1) button.title = '表头需要保留在第一行'
    if (axis === 'column' && onlyColumn && !direction) button.title = '表格至少保留一列'
    button.disabled = !!button.title
    menu.append(button)
  }
  const group = document.createElement('div')
  group.className = 'md-table-align'
  group.setAttribute('role','group')
  group.setAttribute('aria-label','当前列正文对齐方式')
  for (const [label,alignment,path] of alignments) {
    const button = menuButton(label,path,() => alignColumn(view,root,ctx,cell,alignment))
    button.title = '本列正文' + label
    button.setAttribute('role','menuitemradio')
    button.setAttribute('aria-label',label)
    button.setAttribute('aria-checked',String(ctx.align[cell.cellIndex] === alignment))
    group.append(button)
  }
  menu.querySelector('.md-table-delete').before(group)
  document.body.append(menu)
  cell.classList.add('md-cell-target')
  const rect = cell.getBoundingClientRect()
  const pointer = e.type === 'contextmenu' && (e.clientX || e.clientY)
  const x = pointer ? e.clientX : rect.left
  const left = Math.min(x,window.innerWidth - menu.offsetWidth - 6)
  // Leave the selected cell visible, even at the bottom of a narrow sidebar.
  const height = menu.offsetHeight
  const limit = window.innerHeight - height - 6
  let top = rect.bottom + 3
  if (top > limit) top = rect.top - height - 3
  if (top < 6) top = Math.min(pointer ? e.clientY : rect.bottom,limit)
  menu.style.left = Math.max(6,left) + 'px'
  menu.style.top = Math.max(6,top) + 'px'
  const items = [...menu.querySelectorAll('button:enabled')]
  menu.onkeydown = key => {
    if (group.contains(key.target) && (key.key === 'ArrowLeft' || key.key === 'ArrowRight')) {
      key.preventDefault()
      const target = key.target
      const next = key.key === 'ArrowLeft' ? target.previousElementSibling ?? group.lastElementChild
        : target.nextElementSibling ?? group.firstElementChild
      next.focus()
      return
    }
    const at = items.indexOf(document.activeElement)
    const index = {ArrowDown:(at + 1) % items.length, ArrowUp:(at + items.length - 1) % items.length,
      Home:0, End:items.length - 1}[key.key]
    if (index !== undefined) {
      key.preventDefault()
      items[index].focus()
    } else if (key.key === 'Escape' || key.key === 'Tab') {
      key.preventDefault()
      close()
      root.focus({preventScroll:true})
    }
  }
  const outside = event => { if (!menu.contains(event.target)) close() }
  listen(document,'pointerdown',outside)
  listen(document,'focusin',outside)
  listen(document,'scroll',outside)
  listen(window,'resize',close)
  window.addEventListener('blur',close,{signal:controller.signal})
  items[0].focus({preventScroll:true})
}
