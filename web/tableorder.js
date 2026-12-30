import {moveTableItem} from './tablemenu.js'

const cleanups = new WeakMap()

export function destroyOrder(root) {
  cleanups.get(root)?.()
}

// Keep the controls outside the editable cells. Editing replaces their
// contents, and neither handles nor insertion lines should affect layout.
export function attachOrder(view, root, ctx) {
  const scroll = root.querySelector('.md-table-scroll')
  const table = scroll.querySelector('table')
  const columns = [...table.rows[0].cells]
  const rows = [...table.tBodies[0].rows]
  if (columns.length < 2 && rows.length < 2) return

  const line = document.createElement('div')
  line.hidden = true
  line.setAttribute('aria-hidden','true')
  root.append(line)
  let drag, frame

  function move(axis, from, to, keyboard) {
    if (from === to || view.state.readOnly || !root.isConnected) return
    const next = moveTableItem(view,root,ctx.node,axis,from,to)
    if (keyboard && next) {
      const button = next.querySelector('[data-move-' + axis + '="' + to + '"]')
      button?.focus({preventScroll:true})
      button?.scrollIntoView?.({block:'nearest',inline:'nearest'})
    }
  }

  function finish(commit) {
    if (!drag) return
    const {button,id,axis,from,to,doc,marked} = drag
    drag = null
    window.cancelAnimationFrame(frame)
    if (button.hasPointerCapture?.(id)) button.releasePointerCapture(id)
    root.classList.remove('md-moving')
    button.classList.remove('moving')
    for (const cell of marked) cell.classList.remove('md-move-source')
    line.hidden = true
    if (axis === 'column') positionColumns()
    // The document may have changed externally while dragging.
    if (commit && doc === view.state.doc) move(axis,from,to,false)
  }

  function preview() {
    if (!drag) return
    const {column,from,point,edges} = drag
    const bounds = root.getBoundingClientRect()
    const pos = point - (column ? bounds.left - scroll.scrollLeft : bounds.top)
    // Pick a gap on either side of the target's midpoint, then account for
    // removing the source from the list before inserting it in that gap.
    let gap = edges.findIndex(({center}) => center > pos + (pos > edges[from].center ? 2 : -2))
    if (gap < 0) gap = edges.length
    drag.to = gap > from ? gap - 1 : gap
    const edge = gap === edges.length ? edges.at(-1).end : edges[gap].start
    const offset = edge - (column ? scroll.scrollLeft : 0)
    line.hidden = drag.to === from || (column && (offset < 0 || offset > bounds.width))
    line.style[column ? 'left' : 'top'] = offset + 'px'
  }

  function autoScroll() {
    if (!drag) return
    const {column,point} = drag
    const pane = column ? scroll : view.scrollDOM
    const rect = pane.getBoundingClientRect()
    const low = (column ? rect.left : rect.top) + 24
    const high = (column ? rect.right : rect.bottom) - 24
    const amount = point < low ? point - low : point > high ? point - high : 0
    if (!amount) return
    if (!column) {
      const tableBounds = table.getBoundingClientRect()
      if (amount < 0 ? tableBounds.top >= rect.top : tableBounds.bottom <= rect.bottom) return
    }
    const prop = column ? 'scrollLeft' : 'scrollTop'
    const before = pane[prop]
    pane[prop] += Math.sign(amount) * Math.min(14,Math.ceil(Math.abs(amount)/2))
    if (pane[prop] !== before) {
      preview()
      frame = window.requestAnimationFrame(autoScroll)
    }
  }

  function create(axis, elements) {
    if (elements.length < 2) return []
    const column = axis === 'column'
    const arrows = column ? ['ArrowLeft','ArrowRight'] : ['ArrowUp','ArrowDown']
    return elements.map((element,from) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'md-table-grip'
      button.setAttribute('data-move-' + axis,from)
      button.setAttribute('aria-label',column ? '移动第 ' + (from+1) + ' 列' : '移动第 ' + (from+1) + ' 条数据行')
      button.setAttribute('aria-keyshortcuts',arrows.join(' '))
      button.title = column ? '左右拖动调整列顺序' : '上下拖动调整行顺序'
      button.onkeydown = e => {
        if (e.key === 'Escape' && drag) finish(false)
        else if (!drag && arrows.includes(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const to = from + (e.key === arrows[0] ? -1 : 1)
          if (to >= 0 && to < elements.length) move(axis,from,to,true)
        } else return
        e.preventDefault()
        e.stopPropagation()
      }
      button.addEventListener('pointerdown',e => {
        if (drag || e.button !== 0 || e.isPrimary === false || view.state.readOnly ||
            root.querySelector('[data-composing], .resizing')) return
        e.preventDefault()
        button.focus({preventScroll:true})
        button.setPointerCapture?.(e.pointerId)
        const start = column ? e.clientX : e.clientY
        drag = {axis,column,button,id:e.pointerId,doc:view.state.doc,from,to:from,start,marked:[]}
      })
      button.addEventListener('pointermove',e => {
        if (drag?.button !== button || drag.id !== e.pointerId) return
        drag.point = column ? e.clientX : e.clientY
        if (!drag.edges) {
          if (Math.abs(drag.point - drag.start) < 4) return
          drag.edges = elements.map(item => {
            const start = column ? item.offsetLeft + 1 : item.offsetTop + 1
            const size = column ? item.offsetWidth : item.offsetHeight
            return {start,center:start + size/2,end:start + size}
          })
          drag.marked = column ? [...table.rows].map(row => row.cells[from]) : [element]
          for (const cell of drag.marked) cell.classList.add('md-move-source')
          root.classList.add('md-moving')
          button.classList.add('moving')
          line.className = 'md-drop-' + axis
        }
        preview()
        window.cancelAnimationFrame(frame)
        frame = window.requestAnimationFrame(autoScroll)
      })
      button.addEventListener('pointerup',e => { if (drag?.id === e.pointerId) finish(true) })
      for (const type of ['pointercancel','lostpointercapture']) {
        button.addEventListener(type, e => { if (drag?.id === e.pointerId) finish(false) })
      }
      button.onblur = () => { if (drag?.button === button) finish(false) }
      root.append(button)
      return button
    })
  }

  const across = create('column',columns)
  const down = create('row',rows)
  // Keep row handles accessible when the first column is scrolled away.
  function positionColumns() {
    const left = scroll.scrollLeft
    const width = scroll.clientWidth
    // A wide column can occupy the entire sidebar with its center off screen.
    // Center the handle over the visible portion instead.
    const visible = columns.map(cell => {
      const start = cell.offsetLeft - left
      return [Math.max(0,start), Math.min(width,start + cell.offsetWidth)]
    })
    across.forEach((button,i) => {
      // Hiding the captured handle would release focus and cancel a drag.
      const [a,b] = visible[i]
      button.hidden = drag?.button !== button && b - a < 24
      button.style.left = Math.max(12,Math.min((a+b)/2 + 1,width - 12)) + 'px'
    })
  }
  function position() {
    positionColumns()
    const centers = rows.map(row => row.offsetTop + row.offsetHeight/2)
    down.forEach((button,i) => { button.style.top = (centers[i]+1) + 'px' })
  }
  const observer = window.ResizeObserver && new window.ResizeObserver(position)
  for (const element of [scroll,...columns,...rows]) observer?.observe(element)
  scroll.addEventListener('scroll',positionColumns,{passive:true})
  cleanups.set(root,() => {
    observer?.disconnect()
    if (drag) finish(false)
  })
}
