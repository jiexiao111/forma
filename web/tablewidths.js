import {EditorView, StateEffect, invertedEffects} from './vendor.js'

// Column widths are a local viewing preference. Never store the text of a
// table in the browser's preferences or write sizes into Markdown.
const min = 35, max = 2048
const clamp = value => Math.min(max,Math.max(min,Math.round(value)))
const layouts = new WeakMap()

// When two columns have identical labels, swapping them leaves the storage
// key unchanged. Let the editor undo their widths with the content change.
export const widthSwap = StateEffect.define()
export function widthHistory(widths) {
  return [
    invertedEffects.of(tr => tr.effects.filter(e => e.is(widthSwap)).map(({value}) =>
      widthSwap.of({key:value.key, before:value.after, after:value.before}))),
    EditorView.updateListener.of(update => {
      for (const tr of update.transactions) for (const effect of tr.effects) {
        if (!effect.is(widthSwap)) continue
        const {key,after} = effect.value
        const layout = [...update.view.contentDOM.querySelectorAll('.md-table-preview')]
          .map(tableSizing).find(item => item?.key === key)
        if (layout) layout.set(after)
        else widths?.set(key,after)
      }
    }),
  ]
}

export function documentWidths(id) {
  if (!id) return
  const key = 'forma:column-widths:' + id
  let entries = new Map()
  try {
    const data = JSON.parse(window.localStorage.getItem(key))
    if (Array.isArray(data)) entries = new Map(data.slice(-100))
  } catch { /* Storage may be unavailable in an embedded webview. */ }
  return {
    get: table => entries.get(table),
    set(table, widths) {
      entries.delete(table)
      if (widths) entries.set(table,widths)
      if (entries.size > 100) entries.delete(entries.keys().next().value)
      try {
        if (entries.size) window.localStorage.setItem(key,JSON.stringify([...entries]))
        else window.localStorage.removeItem(key)
      } catch { /* Keep the in-memory preference. */ }
    },
  }
}

// Adding a paragraph or changing alignment must not displace a table's
// settings. Disambiguate repeated headers within the same document.
export function tableKey(header, occurrences) {
  let hash = 0
  for (let i=0; i<header.length; i++) hash = (Math.imul(31,hash) + header.charCodeAt(i)) | 0
  const index = occurrences.get(hash) || 0
  occurrences.set(hash,index + 1)
  return hash + '/' + index
}

// Ask the browser for each column's unwrapped width, including font metrics,
// cell padding and inline Markdown. Only constrain the compact columns.
function fitContent(table, cells, available) {
  for (const cell of cells) cell.style.width = ''
  table.style.width = 'max-content'
  const natural = cells.map(cell => Math.ceil(cell.getBoundingClientRect().width))
  table.style.width = ''

  const order = cells.map((_,i) => i).sort((a,b) => natural[a] - natural[b])
  const longest = natural[order.at(-1)]
  // Prefer one line for short values. Reserve at least a double share for
  // the longest column so wider labels can still wrap in narrow sidebars.
  for (const [rank,i] of order.entries()) {
    const width = natural[i]
    if (width * 2 > longest || width * (cells.length - rank + 1) > available) break
    cells[i].style.width = width + 'px'
    available -= width
  }
}

export function attachWidths(view, root, ctx) {
  const table = root.querySelector('table')
  const cells = [...table.rows[0].cells]
  const saved = ctx.widths?.get(ctx.key)
  let widths, cols, drag
  let frame, lastWidth
  // Measure after the widget is mounted, never between keystrokes or during a drag.
  function refresh() {
    if (widths || frame || cells.length < 2) return
    frame = requestAnimationFrame(() => {
      frame = null
      if (widths || drag || !root.isConnected || root.querySelector('textarea')) return
      const available = root.clientWidth
      if (available) fitContent(table,cells,available)
    })
  }
  const container = window.ResizeObserver && new window.ResizeObserver(([entry]) => {
    if (entry.contentRect.width === lastWidth) return
    lastWidth = entry.contentRect.width
    refresh()
  })
  container?.observe(root)
  root.addEventListener('load',refresh,true)
  function stopFitting() {
    if (frame) cancelAnimationFrame(frame)
    container?.disconnect()
    root.removeEventListener('load',refresh,true)
  }

  function apply(values) {
    widths = values
    if (!widths) {
      cols?.remove()
      cols = null
      table.style.tableLayout = table.style.width = root.style.maxWidth = ''
      refresh()
      return
    }
    if (!cols) {
      for (const cell of cells) cell.style.width = ''
      cols = document.createElement('colgroup')
      cols.append(...cells.map(() => document.createElement('col')))
      table.prepend(cols)
    }
    const total = widths.reduce((a,b) => a+b,0)
    table.style.tableLayout = 'fixed'
    table.style.width = total + 'px'
    // Cap an auto-sized block. An explicit width would push the editor's
    // flex container beyond a narrow sidebar instead of scrolling the table.
    root.style.maxWidth = (total + 2) + 'px'
    widths.forEach((width,i) => { cols.children[i].style.width = width + 'px' })
  }
  if (Array.isArray(saved) && saved.length === cells.length &&
      saved.every(value => Number.isInteger(value) && value >= min && value <= max)) apply(saved)
  else refresh()
  if (ctx.read) {
    layouts.set(root,{destroy:stopFitting})
    return
  }

  function save() {
    ctx.widths?.set(ctx.key,widths)
  }
  function reset() {
    if (drag || !widths) return
    apply(null)
    save()
    view.requestMeasure()
  }
  // Only take over sizing on the first actual movement. Until then the
  // browser is free to reflow an ordinary responsive Markdown table.
  function measure() {
    if (widths) return widths
    const measured = cells.map(cell => cell.getBoundingClientRect().width)
    const rounded = measured.map(clamp)
    // Avoid a spurious scrollbar from independently rounding fractional columns.
    const diff = Math.floor(measured.reduce((a,b) => a+b,0)) - rounded.reduce((a,b) => a+b,0)
    const widest = rounded.indexOf(Math.max(...rounded))
    rounded[widest] = clamp(rounded[widest] + diff)
    return rounded
  }
  function resize(start, index, delta) {
    const next = start.slice()
    next[index] = clamp(start[index] + delta)
    // Let the adjacent column absorb the change when possible. Once it
    // reaches its minimum, the table can scroll within the sidebar.
    if (index + 1 < next.length) {
      next[index+1] = clamp(start[index+1] + start[index] - next[index])
    }
    apply(next)
    view.requestMeasure()
  }
  function finish(commit) {
    if (!drag) return
    const {handle, id, before} = drag
    drag = null
    handle.classList.remove('resizing')
    if (handle.hasPointerCapture?.(id)) handle.releasePointerCapture(id)
    if (widths === before) return
    if (commit) save()
    else apply(before)
    view.requestMeasure()
  }

  const handles = cells.map((_,index) => {
    const handle = document.createElement('span')
    handle.className = 'md-column-resize'
    handle.tabIndex = 0
    handle.setAttribute('role','separator')
    handle.setAttribute('aria-orientation','vertical')
    handle.setAttribute('aria-label','调整第 ' + (index + 1) + ' 列宽度')
    handle.setAttribute('aria-valuemin',min)
    handle.setAttribute('aria-valuemax',max)
    handle.title = '拖动调整列宽，双击恢复整表自动列宽'
    handle.addEventListener('pointerdown', e => {
      if (drag || e.button !== 0 || e.isPrimary === false || root.querySelector('[data-composing]')) return
      e.preventDefault()
      handle.focus({preventScroll:true})
      handle.setPointerCapture?.(e.pointerId)
      drag = {handle, id:e.pointerId, x:e.clientX, start:measure(), before:widths}
      handle.classList.add('resizing')
    })
    handle.addEventListener('pointermove', e => {
      if (drag?.handle !== handle || drag.id !== e.pointerId) return
      const delta = e.clientX - drag.x
      if (delta) resize(drag.start,index,delta)
      else if (widths !== drag.before) {
        apply(drag.before)
        view.requestMeasure()
      }
    })
    handle.addEventListener('pointerup', e => { if (drag?.id === e.pointerId) finish(true) })
    for (const type of ['pointercancel','lostpointercapture']) {
      handle.addEventListener(type, e => { if (drag?.id === e.pointerId) finish(false) })
    }
    handle.onblur = () => finish(false)
    handle.ondblclick = reset
    handle.onkeydown = e => {
      if (e.key === 'Escape' && drag) finish(false)
      else if (drag) return
      else if (e.key === 'Enter') reset()
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        resize(measure(),index,e.key === 'ArrowLeft' ? -8 : 8)
        save()
      } else return
      e.preventDefault()
      e.stopPropagation()
    }
    table.parentElement.append(handle)
    return handle
  })

  // Observe the actual headers, since editing text, images loading and
  // viewport changes can all redistribute automatic widths.
  function position() {
    const left = table.getBoundingClientRect().left
    const bounds = cells.map(cell => cell.getBoundingClientRect())
    handles.forEach((handle,i) => {
      const width = Math.round(bounds[i].width)
      handle.style.left = (bounds[i].right - left) + 'px'
      handle.setAttribute('aria-valuenow',width)
      handle.setAttribute('aria-valuetext',width + ' 像素')
    })
  }
  const observer = window.ResizeObserver && new window.ResizeObserver(position)
  for (const cell of cells) observer?.observe(cell)
  layouts.set(root,{
    get key() { return ctx.key },
    get widths() { return widths },
    set(values) { apply(values); save(); view.requestMeasure() },
    save, refresh,
    destroy() { stopFitting(); observer?.disconnect() },
  })
}

export function tableSizing(root) {
  return layouts.get(root)
}
