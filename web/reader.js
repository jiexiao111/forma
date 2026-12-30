import {setupFileViewer} from './editor.js'

// Only redeem the selected file. Nested links resolve against that Markdown
// preview and the original document revision, without starting a workbench.
let context
setupFileViewer(async (at,source) => {
  const initial = at === undefined
  const data = initial ? {ticket:new URLSearchParams(location.search).get('id')} : {...context,at,source}
  const response = await fetch(initial ? './readpreview' : './previewlink', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data), signal:AbortSignal.timeout(15000),
  }).catch(() => { throw new Error('无法连接本地服务，请返回正文重新打开链接。') })
  const file = await response.json()
  if (!response.ok) throw new Error(file.error || '无法打开文件，请检查链接。')
  if (initial) context = {documentId:file.documentId, version:file.version}
  return file
})
