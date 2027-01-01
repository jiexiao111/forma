// Move only the label's scroll position. Keep one owner across dynamic menus
// so switching rows cancels both the dwell and any animation immediately.
const dwell = 600
const pixelsPerSecond = 48
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
let active, timer, frame

function reset() {
  if (!active) return
  clearTimeout(timer)
  cancelAnimationFrame(frame)
  size.disconnect()
  content.disconnect()
  active.scrollLeft = 0
  active.classList.remove('scrolling')
  active = null
}

function measure() {
  const label = active
  if (!label) return
  const end = label.scrollWidth - label.clientWidth
  if (!label.isConnected || !label.clientWidth || end <= 0) return reset()
  if (timer) return

  // Continue from the visible position if resized, even at the old end.
  cancelAnimationFrame(frame)
  const from = Math.abs(label.scrollLeft)
  const direction = getComputedStyle(label).direction === 'rtl' ? -1 : 1
  const start = performance.now()
  function step(now) {
    const distance = from + Math.max(0,now - start) * pixelsPerSecond / 1000
    label.scrollLeft = direction * Math.min(distance,end)
    if (distance < end) frame = requestAnimationFrame(step)
  }
  label.classList.add('scrolling')
  frame = requestAnimationFrame(step)
}

const size = new window.ResizeObserver(measure)
const content = new MutationObserver(reset)
document.addEventListener('pointerover', event => {
  if (event.pointerType !== 'mouse' || event.buttons || reduced.matches) return
  const label = event.target.closest('.scroll-name')
  if (label === active) return
  reset()
  if (!label || label.scrollWidth <= label.clientWidth) return
  active = label
  size.observe(label)
  content.observe(label,{childList:true,subtree:true,characterData:true})
  timer = setTimeout(() => {
    timer = null
    measure()
  },dwell)
})
document.addEventListener('pointerout', event => {
  if (active?.contains(event.target) && !active.contains(event.relatedTarget)) reset()
})
document.addEventListener('pointercancel',reset)
document.addEventListener('visibilitychange',reset)
window.addEventListener('blur',reset)
reduced.addEventListener('change',reset)
