// The standalone window and the browser fallback share controls and scaling.
// Only constant markup goes into this template. Images use the local image endpoint.
document.body.insertAdjacentHTML('beforeend', `
  <dialog id="imageViewer" aria-label="图片预览">
    <div class="row image-controls">
      <span id="imageCaption" class="scroll-name" translate="no"></span>
      <button id="zoomOut" type="button" title="缩小 (−)" aria-label="缩小"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 10h14"/></svg></button>
      <button id="imageSize" type="button" title="原始大小 (0)" aria-live="polite"></button>
      <button id="zoomIn" type="button" title="放大 (+)" aria-label="放大"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 10h14M10 3v14"/></svg></button>
      <button id="fitImage" type="button" title="适应窗口">适应窗口</button>
      <button id="closeImage" type="button" title="关闭预览 (Esc)" aria-label="关闭预览"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M5 5l10 10M15 5 5 15"/></svg></button>
    </div>
    <div id="imageViewport" role="region" aria-label="放大的图片，可拖动或用方向键查看" tabindex="0" autofocus>
      <img alt="" draggable="false">
      <p hidden role="status">图片加载失败，请关闭预览后检查图片路径。</p>
    </div>
  </dialog>
`)

const dialog = document.getElementById('imageViewer')
const standalone = document.body.hasAttribute('data-image-window')
let openWindow
export function setupImageWindow(open) { openWindow = open }

export function enlargeImage(source, event) {
  if (dialog.open || !source.naturalWidth) return
  const src = source.src
  const opening = openWindow?.(new URL(src).searchParams.get('id'))
  if (!opening) return show(source,event)
  // When the menu service is unavailable, retain the in-page controls.
  opening.catch(() => {
    if (source.isConnected && source.src === src && !dialog.open) show(source,event)
  })
}

const get = id => dialog.querySelector('#' + id)
const area = get('imageViewport'), img = area.querySelector('img')
const error = area.querySelector('p')
const smaller = get('zoomOut'), larger = get('zoomIn'), size = get('imageSize')
get('closeImage').onclick = () => dialog.close()
img.onerror = () => {
  img.hidden = true
  error.hidden = false
  smaller.disabled = larger.disabled = size.disabled = get('fitImage').disabled = true
}

function show(source, event) {
  const width = source.naturalWidth, height = source.naturalHeight
  const bounds = source.getBoundingClientRect()
  const x = event?.detail ? (event.clientX - bounds.left) / bounds.width : .5
  const y = event?.detail ? (event.clientY - bounds.top) / bounds.height : .5
  get('imageCaption').textContent = get('imageCaption').title = source.alt || '图片预览'
  error.hidden = true
  img.hidden = false
  img.alt = source.alt
  img.width = width
  img.height = height
  if (!standalone) {
    img.src = source.src
    dialog.showModal()
  }

  // Resize the image itself so SVG text stays sharp. Native scrolling handles
  // trackpads, touch and the arrow keys, even on a very narrow sidebar.
  let scale = 1, fitted = false, drag
  const levels = [.25, .5, .75, 1, 1.25, 1.5, 2, 2.5, 3, 4]
  const fit = () => Math.min(area.clientWidth / width, area.clientHeight / height, standalone ? levels.at(-1) : 1)
  function zoom(next, centerX, centerY) {
    if (img.hidden) return
    const w = area.clientWidth, h = area.clientHeight
    centerX ??= width * scale <= w ? .5 : (area.scrollLeft + w / 2) / (width * scale)
    centerY ??= height * scale <= h ? .5 : (area.scrollTop + h / 2) / (height * scale)
    const full = fit(), min = Math.min(levels[0], full)
    scale = Math.max(min, Math.min(levels.at(-1), next))
    fitted = scale === full
    img.style.width = width * scale + 'px'
    area.scrollLeft = width * scale * centerX - w / 2
    area.scrollTop = height * scale * centerY - h / 2
    area.classList.toggle('can-pan', width * scale > w || height * scale > h)
    size.textContent = Math.round(scale * 100) + '%'
    size.setAttribute('aria-label', size.textContent + '，恢复原始大小')
    size.disabled = get('fitImage').disabled = false
    smaller.disabled = scale <= min
    larger.disabled = scale >= levels.at(-1)
  }
  // Prefer legible diagram text, but avoid opening huge photos too far in.
  zoom(standalone ? fit() : bounds.width >= width * .75 ? 2 : Math.min(1.25, 5 * fit()), x, y)
  smaller.onclick = () => zoom(levels.findLast(level => level < scale) ?? fit())
  larger.onclick = () => zoom(levels.find(level => level > scale) ?? scale)
  size.onclick = () => zoom(1)
  get('fitImage').onclick = () => zoom(fit())
  dialog.onkeydown = e => {
    if (e.altKey || (!standalone && (e.ctrlKey || e.metaKey))) return
    if (e.key === '+' || e.key === '=') larger.click()
    else if (e.key === '-') smaller.click()
    else if (e.key === '0') size.click()
    else return
    e.preventDefault()
  }
  if (standalone) {
    // WebKit exposes Mac trackpad magnification through gesture events.
    let startScale
    area.addEventListener('gesturestart', e => { e.preventDefault(); startScale = scale })
    area.addEventListener('gesturechange', e => {
      e.preventDefault()
      if (startScale && e.scale > 0) zoom(startScale * e.scale)
    })
  }
  area.onpointerdown = e => {
    if (e.target !== img || e.pointerType !== 'mouse' || e.button !== 0 || !area.classList.contains('can-pan')) return
    drag = {x: area.scrollLeft + e.clientX, y: area.scrollTop + e.clientY}
    area.setPointerCapture(e.pointerId)
    area.classList.add('dragging')
  }
  area.onpointermove = e => {
    if (!drag) return
    area.scrollLeft = drag.x - e.clientX
    area.scrollTop = drag.y - e.clientY
  }
  area.onlostpointercapture = () => {
    drag = null
    area.classList.remove('dragging')
  }
  const resize = () => zoom(fitted ? fit() : scale)
  window.addEventListener('resize', resize)
  dialog.onclose = () => {
    window.removeEventListener('resize', resize)
    img.removeAttribute('src')
  }
}

if (standalone) {
  // This page never imports the editor or calls the workbench state API.
  dialog.addEventListener('close', () => window.webkit?.messageHandlers?.closePreview?.postMessage(null))
  dialog.showModal()
  get('imageCaption').textContent = '正在加载图片…'
  smaller.disabled = larger.disabled = size.disabled = get('fitImage').disabled = true
  img.hidden = true
  img.alt = '图片预览'
  img.onload = () => show(img)
  img.addEventListener('error', () => { get('imageCaption').textContent = '图片预览' })
  img.src = './image?id=' + encodeURIComponent(new URLSearchParams(location.search).get('id'))
}

