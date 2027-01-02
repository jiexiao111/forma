import {setupTaskReview,showDiff} from './taskreview.js'
import {createEditor,setupFileViewer} from './editor.js'
import {setupImageWindow} from './zoom.js'
import {createMaterials} from './materials.js'
import {setupWorkspace} from './workspace.js'
import {setupBinding,showPermission} from './bind.js'

const byId = id => document.getElementById(id)
const footer = document.querySelector('footer')
const saveButton = byId('save')
const panel = byId('sessionPanel')
const newThreadPicker = byId('newThreadPicker')
let creatingThread
const threadIdPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const pagePathPattern = /^\/d\/[\w-]{32}\/$/
const unbindPrompt = byId('unbindPrompt')
let unbinding
const pending = byId('pending')
const pageBuild = document.querySelector('meta[name="forma-build"]').content
const updateBanner = byId('updateAvailable')
const refreshApp = byId('refreshApp')
let availableBuild, dismissedBuild, refreshingApp = false
let editor, saved, draft, external, timer, writing, polling, sessionPending, deciding
let selected = null
let revision = 0
let notice = ''
let noticeSequence = 0
let sessionNotice = false
let offline = false
let pageExpired = false
let pageMarker, detecting, detectReason, nextDetection = 0, lastDetection = 0
const detectionDelays = [1500, 3000, 6000]
const transientDetection = new Set(['window','panel','timeout','unavailable','stale','inactive'])
let detectionFailures = 0
const expiredMessage = '此页面的会话关联已失效。请先复制未保存的内容，再从 Forma 菜单重新打开文档。'
let failureKind = ''
const dirty = () => !!saved && draft !== saved.text
const changes = () => saved?.suggestions || []
const number = new Intl.NumberFormat('zh-CN')
const materials = createMaterials(byId('materials'),request)
const workspace = setupWorkspace({request,changeDocument,setPage,report:message=>inform(message,{warning:true})})
const binding = setupBinding({request,submit:session,state:()=>saved})
const surface = new URLSearchParams(location.search).get('surface')
const sidebar = surface !== 'browser' && surface !== 'files'
const filePreferences = surface === 'files' ? window.webkit?.messageHandlers : null
// AppKit scopes both handlers to this page's document. Neither preference
// requires a Markdown save or a change to the active Codex session.
async function preference(handler, value) {
  try { return await handler?.postMessage(value) }
  catch { /* A missing preference must not prevent opening or editing a file. */ }
}
let initialMode = 'edit', filePosition, incomingReview
if (surface === 'files') {
  document.body.classList.add('files-window')
  const [mode, position, review] = await Promise.all([
    preference(filePreferences?.formaFileMode, null),
    preference(filePreferences?.formaFilePosition, null),
    preference(filePreferences?.formaReviewState, null),
  ])
  if (review) incomingReview=JSON.parse(review)
  initialMode = mode === 'edit' || mode === 'source' ? mode : 'read'
  filePosition = position
}
function capturePosition() {
  // A hidden editor has no meaningful geometry. Keep the last visible
  // position when leaving from the materials tab or the review pane.
  if (filePreferences?.formaFilePosition && editor && !onMaterials && !selected && !saved.empty) {
    filePosition = editor.position()
  }
}
async function saveFilePosition() {
  capturePosition()
  if (filePosition) await preference(filePreferences.formaFilePosition, filePosition)
}
const usePreviewWindow = () => sidebar && saved?.imageWindow
// Files keeps linked documents in the right pane, but gives images the same
// full-size viewer as the Codex sidebar. A browser keeps its in-page zoom.
setupImageWindow(imageId => (sidebar || surface === 'files') && saved?.imageWindow &&
  request('imagewindow',{imageId}))
const fileViewer = setupFileViewer(async (at,source,detached) => {
  const id = saved.id, text = draft
  if (!await save() || id !== saved.id || text !== draft || dirty() || external) {
    throw new Error('正文已变化，请先核对文档再打开链接。')
  }
  return request('previewlink',{at,source,version:saved.version,window:detached || undefined})
},usePreviewWindow)
let onMaterials = false, switching = false
let counted
function updateText(node, text) {
  if (node.textContent !== text) node.textContent = text
}

async function request(route, data, signal) {
  if (pageExpired) throw new Error(expiredMessage)
  const path = location.pathname
  let res
  const body = data ? JSON.stringify({...data, documentId:saved?.id,listingId:saved?.listingId}) : undefined
  // Leave time for a one-time native project choice before Codex connects.
  const mayPrompt=['linkfolder','reconnect'].includes(route) ||
    route==='session' && data?.action==='new' && saved.session.needsSelection
  const timeout=AbortSignal.timeout(mayPrompt ? 155000 : route==='regenerate' ? 145000 : data && route!=='sessiondetect' ? 35000 : 10000)
  try {
    res = await fetch('./' + route, {
      method: data ? 'POST' : 'GET', cache: 'no-store', body,
      headers: data ? {'Content-Type': 'application/json'} :
        route==='state?visible=1' && saved && !onMaterials && !document.querySelector('dialog[open]')
          ? {'X-Forma-Document':saved.id} : {},
      signal: signal ? AbortSignal.any([signal,timeout]) : timeout,
      keepalive: !signal && !!body && body.length < 15000,
    })
  } catch {
    throw new Error('暂时连不上 Forma。请确认菜单栏应用仍在运行。')
  }
  let state
  try { state = await res.json() }
  catch { throw new Error('工作台已断开，请从 Forma 菜单重新打开文档。') }
  signal?.throwIfAborted()
  if (path===location.pathname && (res.status===410 || res.status===404 && route.startsWith('state') && surface!=='files')) {
    expirePage()
    throw new Error(expiredMessage)
  }
  if (!res.ok) throw Object.assign(new Error(state.error || '未能完成操作。'), {status:res.status,state:state.state})
  return state
}

function updateMessages() {
  updateBanner.hidden = !availableBuild || availableBuild === dismissedBuild
  refreshApp.disabled = refreshingApp || offline || !!external
  byId('dismissUpdate').disabled = refreshingApp
  byId('messages').hidden = updateBanner.hidden && byId('notice').hidden && byId('failure').hidden && !external
  byId('changed').hidden = !external
  const switched = external && external.id !== saved.id
  byId('overwrite').hidden = !!switched
  updateText(byId('conflictMessage'),switched ? '其他窗口已切换文档。请先复制未保存的内容，再载入新文档。' : '磁盘上的文档也有修改，已暂停自动保存。')
  updateText(byId('reload'),switched ? '载入新文档' : '载入磁盘版本')
}

function setPage(assets) {
  if (assets) { capturePosition(); editor.comments.hide() }
  onMaterials = assets
  byId('writingPane').hidden = footer.hidden = assets || !!saved?.empty
  byId('noDocument').hidden = assets || !saved?.empty
  byId('materials').hidden = !assets
  byId('skip').textContent = assets ? '跳到素材' : '跳到正文'
  if (assets) {
    byId('selectionTools').hidden = true
    const id = saved.id
    void save().then(() => {
      if (onMaterials && saved.id===id) void materials.show(saved)
    })
  } else {
    materials.hide()
    editor.measure()
  }
}

async function changeDocument(action,name,context) {
  if (switching || deciding || sessionPending) throw new Error('请等当前操作完成后再切换文档。')
  switching = true
  try {
    if (!await editor.comments.flush()) throw new Error('请先完成评论保存或投递。')
    if (!await save() || dirty() || external) throw new Error('请先完成保存或处理文件冲突。')
    revision++
    byId('workbench').inert = true
    if (context && (context.id!==saved.id || context.scope!==saved.materialScope)) {
      throw new Error('当前文档或文件夹已切换，请重新选择。')
    }
    if (action==='taskopen') {
      const state=await request(action,context.target)
      if (state.native) return
      if (state.id!==context.target.id) throw new Error('文档已变化，请刷新后再试。')
      receive(state,'switch')
      return ()=>enterReview(context.target)
    }
    if (['trashfolder','trashdocument','movefolder','movedocument'].includes(action)) {
      if (materials.uploading) throw new Error('请等素材上传完成再试。')
      const target=action.endsWith('folder') ? {folderKey:name} : {name,directoryKey:context?.directoryKey}
      await request(action,{...target,version:saved.version})
      return
    }
    if (action==='returnfolder' || action==='linkfolder') {
      const result=await request(action,{currentId:saved.session.currentId})
      if (action==='returnfolder') receive(result,'switch')
      return
    }
    if (action==='switchfolder') {
      const result=await request(action,{folderKey:name})
      if (result.state) receive(result.state,'switch')
      return
    }
    const state = await request(action,{name,previous:context?.previous,version:context?.previous ? saved.version : undefined,
      folderKey:context?.folderKey,targetName:context?.targetName,directoryKey:context?.directoryKey})
    if (action!=='choose') receive(state,'switch')
  } finally {
    switching = false
    byId('workbench').inert = false
    if (saved) { renderStatus(); renderSession() }
  }
}

function error(message = '', kind = '') {
  if (pageExpired) { message=expiredMessage; kind='expired' }
  failureKind = kind
  byId('failure').querySelector('span').textContent = message
  byId('failure').hidden = !message
  byId('retry').hidden = !['poll', 'save'].includes(kind)
  updateMessages()
}

// An unbound or transferred sidebar must not follow the task's new chat.
// Leave the editor in place so any uncommitted input can still be copied.
function expirePage() {
  pageExpired = offline = true
  cancelDetection()
  clearTimeout(timer)
  setPanel(false)
  byId('connection').disabled = saveButton.disabled = true
  byId('starting').hidden = true
  if (saved) {
    saved.session = {status:'offline',detached:true,history:[]}
    renderSession()
  } else updateText(byId('connectionText'),'页面已失效')
  error(expiredMessage)
}
function inform(message, {fromSession = false, warning = false} = {}) {
  const sequence = ++noticeSequence
  sessionNotice = fromSession
  byId('notice').classList.toggle('warning',warning)
  byId('notice').hidden = !message
  byId('notice').querySelector('span').textContent = message || ''
  updateMessages()
  // A recovered operation may dismiss its own notice, never a newer one.
  return () => { if (sequence === noticeSequence) inform('') }
}

function renderStatus() {
  byId('reload').disabled = byId('overwrite').disabled = !!writing
  const [status, icon] = writing ? ['保存中…', 'saveIcon']
    : external ? ['冲突', 'alert']
    : failureKind === 'save' && dirty() ? ['保存失败', 'alert']
    : dirty() ? ['未保存', 'saveIcon'] : ['已保存', 'file']
  updateText(saveButton.querySelector('span'),status)
  saveButton.setAttribute('aria-label', '保存文档，' + status)
  saveButton.querySelector('use').setAttribute('href', '#' + icon)
  saveButton.dataset.warn = String(icon === 'alert')
  if (draft !== counted) {
    counted = draft
    updateText(byId('count'),number.format(draft.replace(/\s/g, '').length) + ' 字符')
  }
  byId('emptyHelp').hidden = !!draft || !!selected || editor.mode !== 'edit'
  const taskButton = byId('taskPending')
  const grouped = saved.local ? saved.taskPendingCount !== undefined : saved.folderBound
  taskButton.hidden = !grouped
  taskButton.disabled = !!external || deciding || switching
  const amount = number.format(changes().length)
  const total = saved.taskPendingCount
  const totalLabel = total == null ? '待审条数暂不可用' : '待审 ' + number.format(total) + ' 条'
  const summary = grouped ? '本篇待审 ' + amount + ' 条，全部文档' + totalLabel : amount + ' 条待审建议'
  updateText(byId('announcements'),summary)
  updateText(byId('pendingScope'),grouped ? '本篇' : '待审')
  updateText(byId('pendingCount'),amount)
  updateText(byId('taskPendingCount'),total == null ? '–' : number.format(total))
  pending.setAttribute('aria-label', '本篇待审建议，' + amount + ' 条' + (selected ? '，退出审阅' : ''))
  pending.title = selected ? '退出审阅 Esc' : '查看本篇待审建议'
  taskButton.title = '批量审阅全部文档，含本篇，' + totalLabel
  taskButton.setAttribute('aria-label',taskButton.title)
  taskButton.classList.toggle('has-pending',total > 0)
  pending.disabled = !changes().length || !!external || deciding
  pending.setAttribute('aria-pressed', String(!!selected))
}

let sessionLabels = new Map(), labelsKey, labelsRequest, nextLabelCheck = 0

// Keep Codex metadata off the document polling path. Preserve the links and
// keyboard focus while a title or project changes in a different window.
async function refreshLabels() {
  if (!labelsKey || panel.hidden || document.hidden || offline || unbinding || binding.open || sessionPending ||
      labelsRequest || Date.now() < nextLabelCheck) return
  const lookup = labelsRequest = request('sessionlabels',{})
  const {labels} = await lookup.catch(() => ({labels:[]}))
  if (lookup !== labelsRequest) return
  labelsRequest = null
  nextLabelCheck = Date.now() + 10000
  sessionLabels = new Map(labels.map(item => [item.id,item]))
  renderSession(true)
}

function sessionName(id, fallback) {
  const label = sessionLabels.get(id)
  const title = label?.title || fallback
  const project = label?.project === null ? '未加入工程' : label?.project
  const archive = label?.archived === true ? '已归档' : ''
  return {title,project,archive,description:[title,archive,project].filter(Boolean).join(' · ')}
}

function showSessionLabel(link, id, fallback, kind, current = false) {
  const {title,project,archive,description} = sessionName(id,fallback)
  let details = description
  if (labelsKey || kind) {
    if (!link.querySelector('.session-heading')) link.replaceChildren(byId('sessionLabel').content.cloneNode(true))
    updateText(link.querySelector('.session-name'),title)
    link.querySelector('.session-current').hidden = !current
    const marker = link.querySelector('.session-archive')
    marker.hidden = !archive
    updateText(marker,archive)
    link.querySelector('small svg').toggleAttribute('hidden',!labelsKey)
    updateText(link.querySelector('small span'),labelsKey ? project || (nextLabelCheck ? '工程信息暂不可用' : '正在读取工程…') : '')
    const permission = showPermission(link,kind)
    if (permission) details += ' · ' + permission
    link.setAttribute('aria-label',(current ? '当前会话，' : '') + details)
  } else {
    if (!link.firstElementChild?.classList.contains('session-name')) {
      const label = document.createElement('span')
      label.className = 'session-name scroll-name'
      link.replaceChildren(label)
    }
    updateText(link.firstElementChild,title)
    link.removeAttribute('aria-label')
  }
  link.title = details + (title === fallback ? '' : '\n' + fallback)
  return description
}

let sessionMenu, panelVersion=0
function closeSessionMenu(restoreFocus=false) {
  if (!sessionMenu) return
  const {more,actions} = sessionMenu
  sessionMenu = null
  more.setAttribute('aria-expanded','false')
  actions.hidden = true
  if (restoreFocus) more.focus()
}

function isCurrentChoice(choice) {
  const s=saved.session
  if (!choice || s.needsSelection || pageExpired || choice.currentId!==s.currentId ||
      choice.documentId!==saved.id || choice.scope!==saved.materialScope ||
      s.pageId && s.pageId!==choice.currentId) return false
  return choice.target==='current' ? choice.threadId===s.currentId :
    choice.threadId!==s.currentId && s.history?.some(item=>item.id===choice.threadId)
}

function setupSessionRow(row,item) {
  row.append(byId('sessionOptions').content.cloneNode(true))
  const more = row.querySelector('.session-more')
  const actions = row.querySelector('.session-actions')
  actions.id = 'session-options-' + (item?.id || 'current')
  more.setAttribute('aria-controls',actions.id)
  more.onclick = () => {
    const closing = sessionMenu?.more === more
    closeSessionMenu()
    if (closing || more.disabled || !row.isConnected) return
    const currentId=saved.session.currentId
    sessionMenu = {more,actions,threadId:item?.id ?? currentId,currentId,documentId:saved.id,
      scope:saved.materialScope,target:item ? 'history' : 'current'}
    actions.querySelector('p').hidden = true
    more.setAttribute('aria-expanded','true')
    actions.hidden = false
    renderSession()
    actions.scrollIntoView?.({block:'nearest'})
  }
  actions.querySelector('.archive-thread').onclick = () => {
    if (sessionMenu?.more===more && row.isConnected) void changeArchive()
  }
  actions.querySelector('.unbind-thread').onclick = () => {
    if (sessionMenu?.more!==more || !isCurrentChoice(sessionMenu)) return
    const choice=sessionMenu
    closeSessionMenu()
    askUnbind(choice,item)
  }
}

function updateSessionMenu(disabled) {
  if (!sessionMenu) return
  const {actions,threadId} = sessionMenu
  const archived = sessionLabels.get(threadId)?.archived
  const unknown = typeof archived !== 'boolean'
  const busy = threadId === saved.session.currentId && saved.session.busy && !archived
  const archive = actions.querySelector('.archive-thread')
  archive.disabled = disabled || unknown || !!busy
  archive.querySelector('use').setAttribute('href',archived ? '#unarchiveIcon' : '#archiveIcon')
  let label = archived ? '取消归档' : '归档会话'
  if (sessionPending === 'archive') label = archived ? '正在取消归档…' : '正在归档…'
  else if (unknown) label = labelsKey && !nextLabelCheck ? '正在读取状态…' : '归档状态暂不可用'
  else if (busy) label = '会话处理中，暂不能归档'
  updateText(archive.querySelector('span'),label)
  actions.querySelector('.unbind-thread').disabled = disabled
}

async function changeArchive() {
  if (!isCurrentChoice(sessionMenu) || sessionPending || switching || deciding || offline || external) return
  const menu = sessionMenu
  const opened=panelVersion
  const {threadId,actions,more,currentId,target} = menu
  const label = sessionLabels.get(threadId)
  if (typeof label?.archived !== 'boolean') return
  const archived = !label.archived
  const scope = labelsKey
  if (archived && target==='current' && (!await save() || dirty() || sessionMenu !== menu || scope !== labelsKey ||
      !isCurrentChoice(menu) || sessionPending || switching || deciding || offline || external)) return
  const error = actions.querySelector('p')
  error.hidden = true
  labelsRequest = null
  sessionPending = 'archive'
  revision++
  renderSession()
  try {
    const result = await request('sessionarchive',{threadId,currentId,target,archived})
    if (scope !== labelsKey) return
    sessionLabels.set(threadId,{...label,archived})
    nextLabelCheck = Date.now() + 10000
    if (sessionMenu === menu) closeSessionMenu()
    if (result.session) updatePageSession(result.session)
    inform(archived ? '会话已归档' : '已取消归档',{fromSession:true})
  } catch (e) {
    nextLabelCheck = 0
    if (sessionMenu === menu) {
      updateText(error,e.message)
      error.hidden = false
    } else inform(e.message,{fromSession:true,warning:true})
  } finally {
    sessionPending = false
    renderSession(true)
    if (opened===panelVersion && scope === labelsKey && !panel.hidden && (!sessionMenu || sessionMenu === menu)) more.focus()
  }
}

setupSessionRow(byId('currentSession'))
panel.addEventListener('click',event => {
  if (sessionMenu && !sessionMenu.more.parentElement.contains(event.target)) closeSessionMenu()
})

function setPanel(show) {
  if (show) panelVersion++
  if (!show) closeSessionMenu()
  if (!show && creatingThread) closeNewThreadPicker()
  if (!show) closeUnbind()
  if (!show && binding.open) binding.close()
  panel.hidden = !show
  byId('connection').setAttribute('aria-expanded', String(show))
  labelsRequest = null
  nextLabelCheck = 0
  if (show) void refreshLabels()
}

function finishSessionAction(opened) {
  if (panel.hidden || opened!==panelVersion) return
  setPanel(false)
  byId('connection').focus()
}

function closeNewThreadPicker() {
  creatingThread = null
  panel.classList.remove('creating')
  newThreadPicker.hidden = true
  byId('newThread').setAttribute('aria-expanded','false')
}

function closeUnbind() {
  unbinding = null
  panel.classList.remove('confirming')
  unbindPrompt.hidden = true
}

function askUnbind(choice, item) {
  const {currentId,threadId} = choice
  if (!threadId || sessionPending) return
  unbinding = choice
  byId('unbindTitle').textContent = item ? '解绑这条历史会话？' : '解绑当前会话？'
  const fallback = item?.title ?? saved.session.currentTitle ?? '当前会话 · ' + threadId.slice(-4)
  byId('unbindTarget').textContent = sessionName(threadId,fallback).description
  const effect = item ? (currentId ? '当前会话保持不变。' : '继续独立编辑。') :
    saved.session.history?.length ? '将尝试切换到最近使用的未归档会话。连接失败时仍可编辑文档。' : '解绑后将继续独立编辑。'
  byId('unbindDetails').textContent = effect + 'Codex 对话、文档、素材和待审建议都会保留。'
  panel.classList.add('confirming')
  unbindPrompt.hidden = false
  byId('cancelUnbind').focus()
}

function cancelUnbind() {
  const button = unbinding?.more
  closeUnbind()
  if (button?.isConnected) button.focus()
}

byId('cancelUnbind').onclick = cancelUnbind
byId('confirmUnbind').onclick = async () => {
  if (!isCurrentChoice(unbinding) || sessionPending || deciding || switching || offline || external) return
  const choice = unbinding
  const opened=panelVersion
  const {threadId,currentId,documentId,target} = choice
  if (target==='current' && (!await save() || dirty() || choice !== unbinding || !isCurrentChoice(choice) || sessionPending)) return
  sessionPending = 'unbind'
  revision++
  renderSession()
  try {
    const state = await request('unbind',{threadId,currentId,target})
    // Never replace edits typed while the association was being removed.
    if (saved.id !== documentId) return
    if (target==='current' && saved.session.pageId===threadId && !state.session.currentId &&
        state.session.detached && pagePathPattern.test(state.detachedPath)) {
      // Keep the editor and any input made during unbinding. Subsequent
      // relative requests now use the task URL, not the revoked page.
      window.history.replaceState(null,'',state.detachedPath+location.search)
      saved.session=state.session
    } else updatePageSession(state.session)
    if (target==='history') inform('已解绑这条历史会话。',{fromSession:true})
    else if (state.session.currentId) {
      inform('已解绑并切换到最近使用的未归档会话。',{fromSession:true})
      openSession(state)
    } else inform(state.session.history?.length ? '已解绑。暂时没有可用的历史会话，仍可编辑文档。' : '已解绑，可以继续独立编辑。',{fromSession:true})
  } catch (e) {
    inform(e.message,{fromSession:true,warning:true})
  } finally {
    sessionPending = false
    finishSessionAction(opened)
    renderSession()
    void poll()
  }
}

function detectionHint(reason) {
  switch (reason) {
    case 'permission': return '请在系统设置中允许 Forma 使用「辅助功能」，也可以在下方手动选择会话。'
    case 'background': return '回到 Codex 后会自动识别，也可以在下方手动选择会话。'
    case 'panel': return '请在右侧展开这个工作台，Forma 会自动重试。也可以手动选择会话。'
    case 'window': return '正在等待 Codex 窗口就绪，也可以在下方手动选择会话。'
    case 'timeout': return '识别超时，Forma 会自动重试。也可以手动选择会话。'
    case 'unavailable': return '暂时无法连接 Codex，稍后会自动重试。也可以手动选择会话。'
    case 'ambiguous': return '无法唯一确定当前会话，请核对名称和工程后手动选择。'
    case 'unverified': return '未能核实会话归属或权限，请在 Codex 中检查后手动选择。'
    default: return '此页面由多个会话共用。请选择历史会话或新建会话。'
  }
}

function renderSession(labelsChanged = false) {
  const s = saved.session || {}
  const sourceName=[saved.folderBound && saved.directory,saved.name].filter(Boolean).join('/')
  editor?.setComments(saved.empty ? null : saved.id,saved.comments,commentTarget(),sourceName)
  const bound = s.bound || s.currentId || (!s.browsing && s.history?.length)
  const recovering = s.status === 'offline' && s.retrying && s.currentId
  const status = offline ? 'failed' : sessionPending === true || recovering ? 'connecting'
    : s.needsSelection ? 'unselected'
    : s.status === 'offline' && bound ? 'failed' : s.status
  const online = status === 'connected'
  byId('emptyHelp').querySelector('p').hidden = !online || !!changes().length
  const kind = s.kind === 'readonly' && (!online || s.observing) ? 'unverified' : s.kind
  const mode = kind === 'readonly' ? '只读保护' : kind === 'ordinary' ? '沿用 Codex'
    : kind === 'unverified' ? '只读待核实' : '权限待核实'
  const identifying = status==='unselected' && detecting && !detectReason
  const label = pageExpired ? '页面已失效' : identifying ? '正在识别…' : status==='unselected' ? '选择会话'
    : online ? mode + (s.busy ? ' · 处理中' : '')
    : status === 'connecting' ? '正在连接…' : status === 'deleted' ? '会话已删除'
    : status === 'archived' ? '会话已归档' : status === 'failed' ? '连接失败' : '独立编辑'
  byId('connection').dataset.status = status
  byId('connection').setAttribute('aria-label','会话菜单，' + label)
  updateText(byId('connectionText'),label)
  if (surface === 'files') {
    byId('fileConnection').dataset.status = status
    updateText(byId('fileConnectionText'),label)
  }
  const desc = byId('sessionDesc')
  const hint = s.currentId && kind === 'ordinary' ? '能否直接修改文件取决于 Codex 设置。' : ''
  const message = status === 'connecting' ? '' : offline ? '工作台已断开，请先恢复连接。'
    : status === 'archived' ? '已停止连接。要继续这条会话，请在当前会话的「…」里取消归档。'
    : s.selectedRoot ? '会话已切换到新文件夹。选好文档前，当前稿件仍保存到原处。'
    : s.browsing ? (s.currentId ? '浏览其他文件夹不会改变当前会话的文件权限。' : '正在独立浏览，选择会话后才会连接。')
    : identifying ? '正在识别当前会话，也可以在下方手动选择。'
    : s.needsSelection ? detectionHint(detectReason)
    : kind === 'readonly' && s.currentId ? '正文先审阅。建文件夹、保存文本素材无需确认。'
    : s.message || (online ? hint : '你可以继续编辑和保存文档。')
  desc.hidden = !message
  updateText(desc, message)
  byId('connection').title = online && s.observing ? message : ''
  const previous = (s.history || []).filter(item => item.id !== s.currentId && threadIdPattern.test(item.id))
  if (sessionMenu && !isCurrentChoice(sessionMenu)) closeSessionMenu()
  const key = JSON.stringify(previous)
  const scope = s.canReadLabels && (s.currentId || previous.length)
    ? JSON.stringify([saved.id,saved.materialScope,s.currentId,key]) : ''
  if (scope !== labelsKey) {
    closeSessionMenu()
    labelsKey = scope
    labelsChanged = true
    labelsRequest = null
    nextLabelCheck = 0
    sessionLabels.clear()
  }
  const current = byId('currentThread')
  const currentRow = byId('currentSession')
  currentRow.hidden = current.hidden = !threadIdPattern.test(s.currentId)
  if (!current.hidden) {
    const name = showSessionLabel(current,s.currentId,s.currentTitle || '当前会话 · ' + s.currentId.slice(-4),kind,true)
    currentRow.querySelector('.session-more').setAttribute('aria-label','更多操作 · 当前会话 · ' + name)
  }
  else {
    current.removeAttribute('aria-label')
    current.replaceChildren()
  }
  if (!current.hidden && status !== 'deleted') {
    current.href = 'codex://threads/' + s.currentId
  } else {
    current.removeAttribute('href')
    current.removeAttribute('title')
  }
  const url = /^(codex:\/\/threads\/)[\da-f-]+(\?|$)/i.test(s.url || '') ? s.url : ''
  const open = byId('openThread')
  const inBrowser = new URLSearchParams(location.search).get('surface') === 'browser'
  open.hidden = !!s.browsing || !inBrowser || !url || !online
  if (url) open.href = url
  else open.removeAttribute('href')
  const selectionOnly = !!s.browsing || !!s.needsSelection || pageExpired
  byId('reconnect').hidden = selectionOnly || online || status === 'deleted' || status === 'archived' || !!s.detached
  byId('bindThread').hidden = selectionOnly || status === 'archived'
  byId('returnFolder').hidden = !s.browsing || s.selectedRoot
  byId('linkFolder').hidden = !s.canLink
  byId('newThread').hidden = !!s.browsing || pageExpired
  const disabled = !!sessionPending || offline || status === 'connecting' || !!external
  binding.update(selectionOnly || disabled || deciding || switching,sessionPending)
  byId('newThread').disabled = pageExpired || disabled || deciding || switching
  byId('reconnect').disabled = selectionOnly || byId('newThread').disabled
  if (creatingThread && (creatingThread.documentId !== saved.id || creatingThread.scope !== saved.materialScope ||
      creatingThread.currentId !== s.currentId)) {
    closeNewThreadPicker()
    byId('newThread').focus()
  }
  for (const button of newThreadPicker.querySelectorAll('[data-kind]')) button.disabled = byId('newThread').disabled
  byId('newThreadBack').disabled = !!sessionPending
  byId('confirmUnbind').disabled = disabled
  byId('cancelUnbind').disabled = !!sessionPending
  updateText(byId('confirmUnbind'),sessionPending === 'unbind' ? '正在解绑…' : '确认解绑')
  const list = byId('historyButtons')
  if (unbinding && !isCurrentChoice(unbinding)) {
    setPanel(false)
    byId('connection').focus()
  }
  updateText(byId('history').querySelector('h2'),s.sessionFolder ? '历史会话（含「'+s.sessionFolder+'」）' : '历史会话')
  byId('history').hidden = !previous.length
  if (list.dataset.key !== key) {
    list.dataset.key = key
    labelsChanged = true
    list.replaceChildren(...previous.map(item => {
      const link = document.createElement('a')
      link.href = 'codex://threads/' + item.id
      link.onclick = event => {
        event.preventDefault()
        if (link.getAttribute('aria-disabled') === 'true') return
        void session('restore',{threadId:item.id,currentId:saved.session.currentId})
      }
      const row = document.createElement('div')
      row.className = 'session-row'
      row.dataset.threadId = item.id
      row.append(link)
      setupSessionRow(row,item)
      return row
    }))
  }
  if (labelsChanged) {
    // Keep each link and its actions together, including keyboard
    // focus when Codex archives a conversation while the menu is open.
    const rows = new Map(Array.from(list.children,row => [row.dataset.threadId,row]))
    const focused = list.contains(document.activeElement) ? document.activeElement : null
    const rank = item => {
      const archived = sessionLabels.get(item.id)?.archived
      return archived === false ? 0 : archived === true ? 2 : 1
    }
    previous.sort((a,b) => rank(a) - rank(b)).forEach((item,i) => {
      const row = rows.get(item.id)
      const [link,button] = row.children
      const name = showSessionLabel(link,item.id,item.title,item.kind)
      link.title = '切换到此会话\n' + link.title
      button.setAttribute('aria-label','更多操作 · ' + name)
      if (row !== list.children[i]) list.insertBefore(row,list.children[i])
    })
    if (focused && document.activeElement !== focused) focused.focus({preventScroll:true})
  }
  const actionsDisabled = !!(disabled || deciding || switching)
  for (const more of panel.querySelectorAll('.session-more')) {
    const id = more.closest('.session-row')?.dataset.threadId
    const externalSession = id && previous.some(item => item.id===id && item.external)
    const retained = s.selectedRoot && !id
    more.hidden = (selectionOnly && !retained) || !!externalSession
    more.closest('.session-row').querySelector('.unbind-thread').hidden = !!retained
    more.disabled = more.hidden || actionsDisabled
  }
  byId('returnFolder').disabled = byId('linkFolder').disabled = actionsDisabled
  updateSessionMenu(actionsDisabled)
  for (const link of list.querySelectorAll('a')) link.setAttribute('aria-disabled',String(disabled || deciding || switching))
  void refreshLabels()
}

function edited(text) {
  draft = text
  clearTimeout(timer)
  if (editor && !external && dirty()) timer = setTimeout(() => save(), 420)
  renderStatus()
}

function receive(state, cause = 'poll', reviewIndex = 0) {
  const initial = !saved
  const changedFile = !initial && state.id !== saved.id
  const changedListing = !initial && state.listingId && state.listingId!==saved.listingId
  const changedLibrary = !initial && (state.materialScope !== saved.materialScope || state.directory !== saved.directory)
  if (changedFile || changedLibrary || !state.session?.needsSelection || !state.session.canDetect) {
    cancelDetection()
    detectReason=undefined
    detectionFailures=0
    nextDetection=0
  } else if (nextDetection!==Infinity && saved?.session?.needsSelection &&
             state.session.foregroundEpoch!==saved.session.foregroundEpoch) {
    // macOS saw Codex regain focus, possibly with the cursor still in chat.
    // Only wake detection. The new request must pass both native checks.
    cancelDetection()
    detectionFailures=0
    nextDetection=0
  }
  if (fileViewer.open && (state.showDocument || changedFile || changedLibrary || state.version !== saved.version && draft !== state.text)) {
    fileViewer.close()
  }
  if (changedFile && cause!=='reload' && (dirty() || writing || editor.composing || editor.comments.unsaved)) {
    clearTimeout(timer)
    external = state
    byId('diskText').textContent = state.text
    updateMessages()
    renderStatus()
    return
  }
  const refreshing = !initial && state.version !== saved.version
  const keepDraft = cause === 'save'
  const reviewChanged = selected &&
    (refreshing || JSON.stringify(state.suggestions) !== JSON.stringify(changes()))
  // Keep the last saved text and version until the user chooses which file
  // to retain. Repeated polls may update the disk preview, never the buffer.
  if (!initial && !keepDraft && cause !== 'reload' && refreshing && draft !== state.text &&
      (dirty() || writing || editor.composing)) {
    clearTimeout(timer)
    external = state
    byId('diskText').textContent = state.text
    saved = {...state, text: saved.text, version: saved.version}
  } else {
    external = null
    saved = state
    if (initial) {
      draft = state.text
      byId('workbench').hidden = footer.hidden = false
      byId('starting').hidden = true
      byId('connection').disabled = !!state.local
      document.body.classList.toggle('local-file',!!state.local)
      editor = createEditor(byId('editor'), draft, edited, state.images, state.id, initialMode, filePosition,
        {request:commentRequest,inform,save,waitForSidebar:!sidebar})
      renderModeButtons()
      if (surface !== 'files' && !state.empty && !window.matchMedia?.('(pointer: coarse)').matches) editor.focus()
    } else if (changedFile) {
      clearTimeout(timer)
      selected = null
      byId('review').hidden = true
      editor.show(true)
      draft = state.text
      editor.replaceDocument(draft, state.images, state.id)
      error()
      inform('')
    } else if (!keepDraft && (refreshing || cause === 'reload') && draft !== state.text) {
      draft = state.text
      editor.apply(draft, cause === 'accept')
    }
  }
  if (!initial && !changedFile) editor.setImages(state.images)
  workspace.show(state)
  if (changedListing) {
    if (onMaterials) byId('writeTab').click()
    queueMicrotask(()=>{ if (!switching && saved.id===state.id && !document.hidden) byId('filesButton').click() })
  }
  if (state.showDocument && onMaterials) byId('writeTab').click()
  if (initial || changedFile) {
    const noFolder=state.empty && !state.folderBound
    const closed=noFolder && !state.canCreateDraft
    if ((noFolder || state.directoryView) && onMaterials) byId('writeTab').click()
    byId('writingPane').hidden = footer.hidden = onMaterials || !!state.empty
    byId('noDocument').hidden = onMaterials || !state.empty
    byId('assetsTab').disabled = !!noFolder
    byId('filesButton').disabled = !!closed || !!state.local
    byId('startDocument').hidden = !!closed
    byId('startFolder').hidden = !noFolder
    if (state.empty) {
      byId('selectionTools').hidden=true
      byId('noDocument').querySelector('p').hidden=!!state.directoryView
      updateText(byId('noDocument').querySelector('p'),closed ? '任务已关闭，选择文件夹继续。' : '当前未打开文档')
    } else if (!onMaterials) editor.measure()
  }
  if (onMaterials) void materials.show(state)
  document.title = [state.name,state.folder,'Forma'].filter(Boolean).join(' · ')
  if (notice !== (state.notice || '')) {
    notice = state.notice || ''
    inform(notice)
  }
  if (failureKind === 'poll' || (failureKind === 'save' && !dirty()) ||
      (failureKind === 'overwrite' && !external)) error()
  if (reviewChanged || cause === 'reject' || cause === 'accept') {
    if (changes().length && selected) {
      const index = changes().findIndex(s => s.id === selected)
      reviewAt(index < 0 ? Math.min(reviewIndex, changes().length - 1) : index, index < 0)
    } else if (selected) {
      const focus=document.activeElement
      endReview(byId('review').contains(focus) || focus===pending)
    }
  }
  renderStatus()
  renderSession()
  updateMessages()
  if (initial && incomingReview) {
    enterReview(incomingReview)
    incomingReview=undefined
  }
}

function commentTarget() {
  const s=saved?.session
  if (s?.browsing || saved?.empty || pageExpired || offline || external || s?.needsSelection || s?.detached ||
      s?.status!=='connected') return null
  if (saved.local) return surface==='files' && s.bound ? s.commentToken : null
  return s.pageId===s.currentId ? s.pageId : null
}

async function commentRequest(route,data,id) {
  if (id!==saved.id || (!['commentsave','commentread','commentrestore'].includes(route) && (data.currentId!==commentTarget() ||
      document.hidden || sessionPending || switching || deciding || selected || onMaterials))) {
    throw new Error('请回到原文档和会话，再发送评论。')
  }
  return request(route,data)
}

// A shared URL cannot identify its host. Only the active Codex window can
// confirm the random marker generated by this particular page instance.
function canDetectSession() {
  const s=saved?.session
  return !s?.browsing && s?.needsSelection && s.canDetect && !s.pageId && !s.currentId &&
    sidebar && !['browser','files'].includes(new URLSearchParams(location.search).get('surface')) &&
    !document.hidden && !pageExpired && !offline && !external && !refreshingApp &&
    !writing && !switching && !deciding && !sessionPending && !creatingThread
}

function cancelDetection() {
  detecting?.abort()
  detecting=null
}

function detectionMiss(reason, now) {
  detectReason=reason || 'unknown'
  if (transientDetection.has(reason)) {
    if (detectionFailures<detectionDelays.length) nextDetection=now+detectionDelays[detectionFailures++]
  } else {
    detectionFailures=0
    if (reason==='permission') nextDetection=now+60000
    if (reason==='unverified') nextDetection=Infinity
  }
}

async function detectSession(activated=false) {
  if (detecting || nextDetection===Infinity || !canDetectSession()) return
  const now=Date.now()
  if (now<nextDetection && (!activated || (detectReason!=='background' && now<lastDetection+1500))) return
  lastDetection=now
  nextDetection=now+15000
  const attempt=detecting=new AbortController()
  const version=revision, id=saved.id, scope=saved.materialScope
  if (!detectReason) renderSession()
  try {
    pageMarker ??= window.crypto.randomUUID().replaceAll('-','')
    const address=location.pathname+'?formaPage='+pageMarker
    if (location.pathname+location.search!==address) window.history.replaceState(window.history.state,'',address)
    const result=await request('sessiondetect',{marker:pageMarker},attempt.signal)
    if (detecting!==attempt || !canDetectSession() || version!==revision ||
        id!==saved.id || scope!==saved.materialScope || location.pathname+location.search!==address) return
    const {sessionPath,session:s}=result
    if (result.matched===false || typeof sessionPath!=='string' || !pagePathPattern.test(sessionPath) ||
        sessionPath===location.pathname || !threadIdPattern.test(s?.pageId) || s.pageId!==s.currentId ||
        s.status!=='connected' || s.needsSelection || !Array.isArray(s.history) ||
        !saved.session.history.some(item=>item.id===s.pageId)) {
      detectionMiss(result.reason,now)
      return
    }
    // Switch relative requests in place, preserving the buffer, selection
    // and undo history. Discard any poll that started at the old address.
    const focused=document.activeElement?.closest('#historyButtons .session-row')?.dataset.threadId
    window.history.replaceState(window.history.state,'',sessionPath)
    revision++
    detectReason=undefined
    saved.session=s
    renderSession()
    if (focused) {
      const link=focused===s.currentId ? byId('currentThread') :
        byId('historyButtons').querySelector('[data-thread-id="'+focused+'"] a')
      link?.focus({preventScroll:true})
    }
  } catch {
    // The manual picker remains available while detection is unavailable.
    if (detecting===attempt) detectionMiss('unavailable',now)
  } finally {
    if (detecting===attempt) {
      detecting=null
      if (saved.session.needsSelection) {
        detectReason ||= 'unknown'
        renderSession()
      }
    }
  }
}

async function poll() {
  if (pageExpired || writing || deciding || sessionPending || polling || switching) return
  const version = revision
  polling = true
  try {
    const remote = await request(document.hidden ? 'state' : 'state?visible=1')
    if (version !== revision) return
    if (offline && nextDetection!==Infinity && detectReason!=='permission') {
      detectionFailures=0
      nextDetection=0
    }
    offline = false
    availableBuild = remote.buildId !== pageBuild ? remote.buildId : undefined
    receive(remote)
    if (sidebar && remote.commentProbe && !document.hidden && !saved.local &&
        saved.id===remote.id && saved.version===remote.version && commentTarget()===remote.session.pageId &&
        remote.session.pageId) {
      // Only a visible, connected sidebar can acknowledge this attempt. A
      // dropped reply can be acknowledged by the next poll without resending.
      void request('commentready',{currentId:remote.session.pageId,probe:remote.commentProbe}).catch(()=>{})
    }
    void detectSession()
  } catch (e) {
    if (version !== revision) return
    cancelDetection()
    offline = true
    if (saved) renderSession()
    else byId('starting').hidden = true
    if (failureKind !== 'save') error(e.message, 'poll')
  } finally { polling = false }
}

async function save(forceVersion = null) {
  if (pageExpired) return false
  // An autosave, ⌘S and a visibility change can wait on the same write.
  while (writing) {
    if (!await writing) return false
    if (!dirty()) return true
  }
  if (!saved || (external && forceVersion === null) || editor.composing || deciding) return false
  if (!dirty() && forceVersion === null) return true
  clearTimeout(timer)
  revision++
  const data = {text: draft, version: forceVersion ?? saved.version}
  if (forceVersion !== null) data.force = true
  writing = request('save', data).then(state => {
    error()
    offline = false
    receive(state, 'save')
    return true
  }).catch(e => {
    if (e.state) receive(e.state)
    if (!external) error(e.message, 'save')
    else if (!e.state) error(e.message, 'overwrite')
    else if (failureKind === 'overwrite') error()
    return false
  }).finally(() => {
    writing = null
    renderStatus()
    if (dirty() && !failureKind && !external) {
      clearTimeout(timer)
      timer = setTimeout(() => save(), 420)
    }
  })
  renderStatus()
  return writing
}

// A navigation response can refer to the destination. It never changes
// the chat that owns the source sidebar, including during the next poll.
function updatePageSession(next) {
  const {pageId,needsSelection}=saved.session
  if (pageExpired || needsSelection || pageId && next.currentId!==pageId) return
  saved.session = next
}

function openSession({openUrl,browserUrl}) {
  const deep = /^codex:\/\/threads\/[\da-f-]+(\?|$)/i.test(openUrl || '')
  if (new URLSearchParams(location.search).get('surface')!=='browser') {
    // The native app can already have opened the destination after verification.
    if (deep) location.href = openUrl
    return
  }
  const target = browserUrl || (deep && new URL(openUrl).searchParams.get('browserUrl'))
  if (!target) return
  let url
  try { url = new URL(target) } catch { /* Reject malformed destinations. */ }
  if (!url || url.origin!==location.origin || url.username || url.password ||
      !pagePathPattern.test(url.pathname) || url.search || url.hash) {
    return inform('无法确认工作台地址，请从 Forma 菜单重新打开文档。',{fromSession:true,warning:true})
  }
  if (url.pathname===location.pathname) return
  if (dirty() || writing || editor?.composing || editor?.comments.unsaved || taskReview.unsaved || external) {
    return inform('当前页面有未保存的修改。请先保存，再打开目标会话。',{fromSession:true,warning:true})
  }
  url.searchParams.set('surface','browser')
  location.href = url.href
}

function switchFailure(choice,reason) {
  const label=id=>{
    const name=sessionLabels.get(id)?.title
    if (!name) return ''
    return '「'+(name.length>36 ? name.slice(0,35)+'…' : name)+'」'
  }
  const target=label(choice.threadId) || '这条会话'
  const current=label(choice.currentId)
  const kept=choice.currentId ? (current ? '仍在'+current+'。' : '当前会话未变。') : '仍可独立编辑。'
  return '未能切换到'+target+'，'+kept+reason
}

async function session(action,choice) {
  if (sessionPending || deciding || switching) return
  const documentId=saved.id
  const opened=++panelVersion
  const picker=creatingThread
  if (action==='restore' && saved.session.needsSelection) {
    cancelDetection()
    nextDetection=Infinity
    renderSession()
  }
  if (!await save()) return
  // A save may still be in flight when the user cancels or chooses a different row.
  if (dirty() || sessionPending || deciding || switching || saved.id!==documentId || opened!==panelVersion) return
  if (choice && saved.session.currentId!==choice.currentId) return
  if (action==='new' && (!picker || picker!==creatingThread)) return
  if (action==='bind' && !binding.isSelected(choice.threadKey)) return
  if (action==='restore' && (panel.hidden || !saved.session.history.some(item=>item.id===choice.threadId))) return
  sessionPending = action==='bind' ? 'bind' : true
  revision++
  renderSession()
  try {
    const fresh = action==='bind' ? await request('bindsession', choice) :
      action === 'reconnect' ? await request('reconnect', {}) :
      await request('session', {action,...choice})
    if (fresh.cancelled) return
    // The picker and sessionPending pause detection. Keep the previous retry
    // policy on cancellation or failure, including a denied verification.
    if (action==='new' && saved.session.needsSelection && fresh.openUrl) nextDetection=Infinity
    updatePageSession(fresh.session)
    error()
    if (!fresh.openUrl && !fresh.browserUrl && fresh.session.status !== 'connected') {
      inform(fresh.session.message || '暂时无法连接 Codex。',{fromSession:true,warning:true})
    } else if (sessionNotice) inform('')
    finishSessionAction(opened)
    openSession(fresh)
  } catch (e) {
    finishSessionAction(opened)
    inform(action==='restore' ? switchFailure(choice,e.message) : e.message,{fromSession:true,warning:true})
  } finally {
    sessionPending = false
    renderSession()
    void poll()
  }
}

function enterReview({id,suggestionId}) {
  const index=changes().findIndex(item=>item.id===suggestionId)
  if (id!==saved.id || index<0 || external || dirty()) {
    inform('文档或建议已变化，请重新打开批量审阅。',{warning:true})
    return
  }
  reviewAt(index)
  byId('comparison').focus({preventScroll:true})
}

function reviewAt(index, reposition=true) {
  const all = changes()
  if (!all.length) return endReview()
  const item = all[index]
  if (!item) return
  const focus = document.activeElement
  const entering = !selected
  const inReview = byId('review').contains(focus)
  const changed = selected !== item.id && focus.id !== 'previous' && focus.id !== 'nextButton'
  const found = item.start >= 0
  const different = item.conflict
  if (entering) {
    capturePosition()
    editor.show(false)
    byId('review').hidden = false
  }
  selected = item.id
  updateText(byId('position'),number.format(index + 1) + ' / ' + number.format(all.length))
  byId('previous').disabled = index === 0 || deciding
  byId('nextButton').disabled = index === all.length - 1 || deciding
  byId('bulk').hidden = all.length < 2
  // The comparison block supplies the paragraph spacing around the edit.
  // Keep both versions of the changed text, including whitespace, verbatim.
  byId('prefix').textContent = found ? saved.text.slice(0, item.start).replace(/\n{1,2}$/, '') : ''
  byId('suffix').textContent = found ? saved.text.slice(item.end).replace(/^\n{1,2}/, '') : saved.text
  byId('originalLabel').textContent = different ? '提出请求时的原文' : '原文'
  showDiff(byId('original'),byId('proposed'),item.before,item.after)
  byId('localBlock').hidden = !different || !found || item.textConflict===false
  byId('local').textContent = item.current || '（空白）'
  byId('retryActions').hidden = !different
  byId('keepLatest').hidden = !item.latestId
  byId('keepLatest').disabled = deciding
  byId('retryOne').disabled = byId('retryAll').disabled = deciding
  byId('retryAll').hidden = all.filter(s=>s.conflict && (!s.latestId || s.olderIds)).length<2
  if (!deciding) byId('retryStatus').textContent=''
  byId('clash').hidden = !different
  byId('clash').textContent = item.latestId ?
    (item.olderIds?'这是最新建议。':'这是较早的建议。')+'多条建议修改了同一处。'+(item.textConflict?'正文也已变化。':'') : !found ? '无法确定原文位置。请手动整合，或拒绝这条建议。' :
    item.textConflict===false ? '这条建议也与其他建议重叠，请单独审阅。' : '这部分内容已经变化，请对照后单独决定。'
  byId('accept').querySelector('span').textContent = different && found && item.textConflict!==false ? '替换我的内容' : '接受'
  byId('accept').disabled = !found || deciding
  byId('reject').disabled = deciding
  byId('rejectAll').disabled = deciding
  byId('acceptAll').disabled = all.every(s => s.conflict) || deciding
  byId('acceptAll').title = all.some(s => s.conflict) ? '只接受没有冲突的建议' : ''
  byId('done').disabled = deciding
  if (!onMaterials && (entering || inReview && (changed || focus.disabled || focus.closest('[hidden]')))) {
    byId('comparison').focus({preventScroll:true})
  }
  if (reposition) requestAnimationFrame(() => {
    if (selected !== item.id) return
    const body = byId('sheets')
    const diff = byId('comparison').getBoundingClientRect()
    const available = body.clientHeight
    const above = Math.max(8, Math.min(56, available / 8, available - diff.height - 12))
    body.scrollTop += diff.top - body.getBoundingClientRect().top - above
  })
  renderStatus()
}

function endReview(restore=true) {
  if (!selected || deciding) return
  selected = null
  byId('review').hidden = true
  editor.show(true)
  if (restore && !onMaterials) editor.focus()
  renderStatus()
}

async function decide(decision, bulk) {
  if (deciding || !selected || dirty() || external) return
  const index = changes().findIndex(s => s.id === selected)
  const latest=changes()[index]?.latestId
  const chosen = changes().filter(s => decision==='latest' ? latest && s.latestId===latest :
    bulk ? decision==='reject' || !s.conflict : s.id === selected)
  if (decision==='latest' && !confirm('移除这组中较早的 '+(chosen.length-1)+' 条建议？最新建议仍待审，正文不变。')) return
  if (bulk && decision==='reject' && !confirm('拒绝当前文档全部 '+chosen.length+' 条建议（含冲突）？正文不变。')) return
  if (index < 0 || !chosen.length) return
  const confirmConflict = !bulk && decision === 'accept' && chosen[0].conflict
  if (confirmConflict && chosen[0].start < 0) return
  if (confirmConflict && !confirm('确定用建议替换你现在的内容吗？')) return
  revision++
  deciding = true
  reviewAt(index, false)
  try {
    const next = await request('decide', {
      ids: chosen.map(s => s.id), version: saved.version, decision, confirmConflict,
    })
    error()
    deciding = false
    receive(next, decision, index)
    if (next.warning) inform(next.warning,{warning:true})
  } catch (e) {
    deciding = false
    if (e.state) receive(e.state)
    inform(e.message,{warning:true})
    if (selected) reviewAt(Math.max(0, changes().findIndex(s => s.id === selected)))
    void poll()
  }
}

async function retryDocument(all) {
  if (!selected || deciding || external || dirty()) return
  const target=changes().find(s=>s.id===selected)
  const items=changes().filter(s=>s.conflict && (!s.latestId || s.olderIds) &&
    (all || s.id===(target?.latestId||selected)))
  const ids=items.map(s=>s.id)
  const groups=Object.fromEntries(items.filter(s=>s.olderIds).map(s=>[s.id,s.olderIds]))
  if (!ids.length || !confirm('让 Codex 根据最新正文和每组最新建议重新生成 '+ids.length+' 条修改？成功后替换对应整组旧建议，失败时保留，正文不变。')) return
  const index=changes().findIndex(s=>s.id===selected)
  const {id,version}=saved
  deciding=true
  revision++
  reviewAt(index,false)
  let count=0,message
  try {
    for (let i=0;i<ids.length;i+=100) {
      byId('retryStatus').textContent='正在重新生成…'
      const result=await request('regenerate',{id,version,groups,ids:ids.slice(i,i+100)})
      count+=result.processed
    }
  } catch(e) { message=e.message }
  finally {
    deciding=false
    await poll()
    if (selected) reviewAt(Math.min(index,changes().length-1))
    inform('已重新生成 '+count+' 条。'+(ids.length>count?'其余建议请刷新核对。':'')+(message||''),
      {warning:ids.length>count || !!message})
  }
}
byId('keepLatest').onclick=()=>decide('latest',false)
byId('retryOne').onclick=()=>retryDocument(false)
byId('retryAll').onclick=()=>retryDocument(true)
// The two review buttons wait on the same write. A later choice, including
// returning to the editor, supersedes the earlier request to open a review.
let reviewRequest=0
async function readyForReview() {
  const request=++reviewRequest
  return await save() && request===reviewRequest && !onMaterials && !dirty() && !external && !switching
}
const taskReview=setupTaskReview(request, readyForReview, async body => {
  if (deciding || dirty() || external || switching) throw new Error('请先保存当前文档。')
  deciding=true
  revision++
  try { return await request('taskdecide',body) }
  finally { deciding=false; void poll() }
}, (target,panel)=>changeDocument('taskopen',null,{
  id:saved.id, scope:saved.materialScope, target:saved.local ? {...target,panel} : target,
}), incomingReview?.panel)
saveButton.onclick = () => save()
pending.onclick = async () => {
  if (selected) return endReview()
  if (await readyForReview()) reviewAt(0)
}
byId('done').onclick = () => endReview()
for (const [id, decision] of [['accept','accept'], ['reject','reject']]) {
  byId(id).onclick = () => decide(decision, false)
  byId(id + 'All').onclick = () => decide(decision, true)
}
for (const [id, jump] of [['nextButton', 1], ['previous', -1]]) {
  byId(id).onclick = () => reviewAt(changes().findIndex(s => s.id === selected) + jump)
}
function renderModeButtons() {
  for (const button of byId('modes').children) {
    button.setAttribute('aria-pressed', String(button.dataset.mode === editor.mode))
  }
}
for (const button of byId('modes').children) {
  button.onclick = () => {
    if (deciding) return
    endReview()
    editor.setMode(button.dataset.mode)
    if (filePreferences) void preference(filePreferences.formaFileMode, editor.mode)
    renderModeButtons()
    renderStatus()
  }
}

byId('dismissUpdate').onclick = () => {
  dismissedBuild = availableBuild
  updateMessages()
}
refreshApp.onclick = async () => {
  if (refreshingApp || updateBanner.hidden || offline || external) return
  const busy = () => switching || sessionPending || deciding || materials.uploading || editor?.composing || taskReview.unsaved
  if (busy()) {
    inform(materials.uploading ? '请等素材上传完成后再刷新。' : '请等当前操作完成后再刷新。')
    return
  }
  refreshingApp = true
  updateMessages()
  try {
    if (!await editor.comments.flush() || !await save() || dirty() || external) return
    // The service may have stopped again since the last poll. Never navigate
    // away from an active editor if this check fails or new input arrives.
    const remote = await request('state')
    if (filePreferences) await saveFilePosition()
    if (remote.buildId && remote.buildId !== pageBuild && !busy() && !dirty() && !writing && !external && !editor.comments.unsaved) {
      location.reload()
    }
  } catch (e) {
    error(e.message,'poll')
  } finally {
    refreshingApp = false
    updateMessages()
  }
}
byId('notice').querySelector('button').onclick = () => inform('')
byId('retry').onclick = () => failureKind === 'save' ? save() : poll()
byId('reload').onclick = () => {
  if (external && confirm('放弃当前未保存的编辑，载入磁盘版本？')) {
    error()
    receive(external, 'reload')
    editor.focus()
  }
}
byId('overwrite').onclick = () => {
  if (external && confirm('确定用编辑器中的内容覆盖磁盘版本？')) save(external.version)
}
byId('skip').onclick = e => {
  e.preventDefault()
  if (onMaterials) byId('materials').querySelector('input[type=search]')?.focus()
  else if (selected) byId('comparison').focus()
  else editor?.focus()
}
byId('connection').onclick = () => setPanel(panel.hidden)
byId('currentThread').onclick = () => setPanel(false)
byId('openThread').onclick = () => {
  setPanel(false)
  // Keep the native link navigation synchronous. Only this explicit click
  // counts as an open; the sidebar's page load and visibility polls do not.
  void request('openincodex',{}).catch(e=>inform(e.message,{fromSession:true,warning:true}))
}
for (const id of ['returnFolder','linkFolder']) byId(id).onclick = async () => {
  setPanel(false)
  byId('connection').focus()
  try { await changeDocument(id.toLowerCase()) }
  catch (e) { inform(e.message,{warning:true}) }
}
byId('reconnect').onclick = () => session('reconnect')
byId('newThread').onclick = () => {
  if (saved.session.needsSelection) cancelDetection()
  creatingThread = {documentId:saved.id,scope:saved.materialScope,currentId:saved.session.currentId}
  panel.classList.add('creating')
  byId('newThread').setAttribute('aria-expanded','true')
  newThreadPicker.hidden = false
  newThreadPicker.querySelector('[data-kind]').focus()
}
byId('newThreadBack').onclick = () => {
  closeNewThreadPicker()
  byId('newThread').focus()
}
for (const button of newThreadPicker.querySelectorAll('[data-kind]')) {
  button.onclick = () => {
    if (creatingThread) void session('new',{kind:button.dataset.kind,currentId:creatingThread.currentId})
  }
}
function closeOutside(e) {
  reviewRequest++
  if (!panel.hidden && !e.target.closest('#connection, #sessionPanel')) setPanel(false)
}
document.addEventListener('pointerdown', e => {
  document.body.classList.remove('keyboard')
  closeOutside(e)
})
document.addEventListener('focusin', closeOutside)
document.addEventListener('keydown', e => {
  reviewRequest++
  if (e.key === 'Tab' || e.key === 'Escape') document.body.classList.add('keyboard')
  if (e.defaultPrevented || e.isComposing || e.keyCode===229) return
  if (e.metaKey !== e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
    e.preventDefault()
    void save()
  }
  // Let the focused control handle Escape first, then close just one layer.
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return
  if (creatingThread && !sessionPending) byId('newThreadBack').click()
  else if (binding.open && !sessionPending) binding.back()
  else if (unbinding && !sessionPending) cancelUnbind()
  else if (sessionMenu) closeSessionMenu(true)
  else if (!panel.hidden) {
    setPanel(false)
    byId('connection').focus()
  } else if (!workspace.escape()) {
    if (editor?.comments.open) editor.comments.hide()
    else if (selected && !onMaterials) endReview()
    else return
  }
  e.preventDefault()
})
document.addEventListener('compositionend', () => {
  if (dirty()) { clearTimeout(timer); timer = setTimeout(() => save(), 420) }
})
// AppKit waits for the actual save result before replacing the right pane.
// Keep the original editor alive when another edit arrives during the write.
if (surface === 'files') window.formaSaveFile = async () => {
  const busy = () => editor?.composing || deciding || materials.uploading || refreshingApp
  if (!saved) return ''
  if (busy()) return '当前操作尚未完成，请稍后重试。'
  if (taskReview.unsaved) return taskReview.feedbackWarning()
  if (!await editor.comments.flush()) return '评论尚未保存，请检查评论列表后再切换。'
  const ok = await save()
  if (ok && !external && !dirty() && !writing && !busy()) await saveFilePosition()
  if (external) return '文档在其他地方发生了变化，请先处理右侧的冲突。'
  if (taskReview.unsaved) return taskReview.feedbackWarning()
  if (!ok || dirty() || writing || busy() || editor.comments.unsaved) return '当前文档尚未保存，请检查右侧提示后重试。'
  return ''
}
window.addEventListener('beforeunload', e => {
  if (dirty() || writing || editor?.comments.unsaved || taskReview.unsaved) {
    void editor?.comments.flush()
    void save()
    e.preventDefault()
    e.returnValue = true
  }
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelDetection()
    detectionFailures=0
    if (nextDetection!==Infinity) nextDetection=0
    void editor?.comments.flush()
    void save()
  } else {
    nextLabelCheck = 0
    void poll()
  }
})
window.addEventListener('focus', () => {
  if (document.hidden) return
  if (saved?.session?.needsSelection && !offline) void detectSession(true)
  else if (saved?.session?.pageId || offline) void poll()
})
window.addEventListener('pagehide', () => {
  cancelDetection()
  void editor?.comments.flush()
  if (dirty()) void save()
})
setInterval(() => { if (!document.hidden) void poll() }, 1500)
void poll()
