import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { pageComments } from './comments.mjs'
import { Failure, MAX_BYTES } from './library.mjs'
import { addMaterial, currentPreview, listMaterials, materialScope, previewImage, previewLink, previewMaterial } from './materials.mjs'
import { pageBinding } from './addresses.mjs'

const assets = new Map([['','text/html'],['styles.css','text/css'],['fonts/font.css','text/css'],
  ['reviewdiff.js','text/javascript'],['names.js','text/javascript'],
  ['fonts/public-sans.woff2','font/woff2'],['taskreview.js','text/javascript'],['app.js','text/javascript'],['bind.js','text/javascript'],
  ['materials.js','text/javascript'],['materials.css','text/css'],['workspace.js','text/javascript'],
  ['editor.js','text/javascript'],['chatmarks.js','text/javascript'],['images.js','text/javascript'],['tables.js','text/javascript'],
  ['tablemenu.js','text/javascript'],['tablewidths.js','text/javascript'],
  ['tableorder.js','text/javascript'],
  ['reader.html','text/html'],['reader.js','text/javascript'],
  ['zoom.html','text/html'],['zoom.js','text/javascript'],['vendor.js','text/javascript']])

// Fingerprint the running code once. Rebuilding the same files or restarting
// the service alone should not prompt a refresh. Document revisions are separate.
function workbenchBuild() {
  const hash=createHash('sha256')
  const files=[...assets.keys()].map(route=>'../web/'+(route||'index.html'))
  const modules=readdirSync(new URL('./',import.meta.url)).filter(name=>name.endsWith('.mjs')).sort()
  for (const file of [...files,...modules]) {
    const bytes=readFileSync(new URL(file,import.meta.url))
    hash.update(file+'\0'+bytes.length+'\0').update(bytes)
  }
  return hash.digest('hex').slice(0,32)
}

function send(res, status, data, type='application/json') {
  res.writeHead(status, {'Content-Type':type.startsWith('text/')||type==='application/json'?type+'; charset=utf-8':type})
  res.end(type==='application/json'?JSON.stringify(data):data)
}
async function payload(req) {
  const list=[]
  let n=0
  for await(const part of req) {
    n+=part.length
    if (n>MAX_BYTES*2+8192) throw new Failure('正文过大，无法保存。',413)
    list.push(part)
  }
  try {
    const obj=JSON.parse(Buffer.concat(list).toString())
    if (obj && typeof obj==='object'&&!Array.isArray(obj)) return obj
  } catch {}
  throw new Failure('请求内容不完整。')
}
export function describe(error) {
  if (error instanceof Failure) return error.message
  if (error.code==='ENOSPC') return '本机存储空间不足，请腾出空间后重试。'
  if (['EACCES','EPERM','EROFS'].includes(error.code)) return '文件无法写入，请检查访问权限。'
  return '操作未完成。请保留编辑内容，检查文件和本地服务后重试。'
}

// Check only an existing page. A late request must never restore a dropped
// view, start reconnecting, or borrow another sidebar's current binding.
function currentPage(app,key,view,refresh=true) {
  try {
    if (view.local) return app.access.get(key)===view && app.addresses.owners.get(key)==='file:'+view.doc.id &&
      (!refresh || app.resolveView(key)===view)
    const source=view.source ?? view
    const root=app.views.get(view.task.id)
    if (!root || root.forThread(app.addresses.threads.get(key))!==source || (source.browsers.get(key) ?? source)!==view) return false
    pageBinding(app,view,key)
    return true
  } catch { return false }
}

// An unguessable capability per workbench. The browser cannot supply paths.
export async function serve(app,preferredPort=0) {
  const buildId=workbenchBuild()
  const frames=new Map()
  const windows=new Map()
  const page=readFileSync(new URL('../web/index.html',import.meta.url),'utf8').replace('__FORMA_BUILD__',buildId)
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    if ('http://'+req.headers.host!==app.origin || (req.headers.origin && req.headers.origin!==app.origin)) return send(res,403,{error:'访问来源不匹配。'})
    // Never give an HTML file the workbench's capability URL or origin.
    // The one-use frame can run its own inline diagram controls in isolation.
    if (req.method==='GET' && frames.has(req.url)) {
      if (req.headers['sec-fetch-dest']!=='iframe') return send(res,403,{error:'仅允许在工作台内预览。'})
      const frame=frames.get(req.url)
      frames.delete(req.url)
      if (!currentPage(app,frame.key,frame.view) || !currentPreview(frame.view,frame)) {
        return send(res,404,{error:'预览已过期。'})
      }
      res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'")
      return send(res,200,frame.text,'text/html')
    }
    const match=/^\/d\/([\w-]{32})\/([a-z.]*|fonts\/[a-z0-9.-]+)(?:\?[^#]*)?$/.exec(req.url)
    if (!match || !app.addresses.owners.has(match[1])) return send(res,404,{error:'请从 Forma 菜单重新打开文档。'})
    const [,key,route]=match
    const material=route==='materials'||route==='material'
    let view
    try {
      if (req.method==='GET'&&assets.has(route)) {
        // Start reconnecting while the browser loads the editor. Serve the
        // shell even if a file is missing so it can display the state error.
        if (!route) try { app.resolveView(key,new URL(req.url,app.origin).searchParams.get('surface')==='files') } catch {}
        const data=route ? readFileSync(new URL('../web/'+route,import.meta.url)) : page
        return send(res,200,data,assets.get(route))
      }
      if (route.startsWith('fonts/')) return send(res,404,{error:'未找到字体资源。'})
      if (req.method!=='GET' && req.headers.origin!==app.origin) return send(res,403,{error:'仅允许从当前工作台操作。'})
      view=app.resolveView(key)
      // Attach private drafts only to a full workbench document response,
      // including a file switch before the next poll. Never expose via CLI.
      const withComments=state=>state?.session && state.id && (view.local || app.addresses.owners.has(key)) && state.id===view.doc.id
        ? {...state,comments:pageComments(view.doc)} : state
      if (req.method==='GET'&&route==='state') {
        const visible=new URL(req.url,app.origin).searchParams.get('visible')==='1'
        return send(res,200,{...withComments(await app.pageState(view,key,visible,req.headers['x-forma-document'])),buildId})
      }
      if (req.method==='GET'&&route==='image') {
        const dest=req.headers['sec-fetch-dest']
        if (dest && dest!=='image') return send(res,403,{error:'仅允许在正文中预览图片。'})
        const {type,data}=previewImage(view,new URL(req.url,app.origin).searchParams.get('id'))
        // Keep SVG in an isolated image context, including on older clients.
        res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; frame-ancestors 'none'; sandbox")
        return send(res,200,data,type)
      }
      if (material) {
        const query=new URL(req.url,app.origin).searchParams
        const scope=query.get('scope'), id=query.get('documentId')
        const initial=materialScope(view)
        const checkScope=(final=false)=>{
          // A closed material list no longer needs the next document scan.
          if (route==='materials' && res.destroyed) throw new Failure('素材列表请求已取消。')
          // A Files selection or its task membership can change while
          // reading references or waiting for the final upload bytes.
          if (!currentPage(app,key,view,final) || initial!==materialScope(view) ||
              (scope!==null ? scope!==initial : !id || id!==view.doc.id)) {
            throw new Failure('素材库已切换，请刷新列表。',409)
          }
        }
        checkScope()
        if (req.method==='GET') {
          if (route==='materials') return send(res,200,await listMaterials(view.doc,view.workspace,checkScope))
          const {type,data}=previewMaterial(view.doc,query.get('id'),view.workspace)
          res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; sandbox")
          return send(res,200,data,type)
        }
        if (route!=='material'||req.method!=='POST'||req.headers.origin!==app.origin||
          req.headers['content-type']?.split(';')[0]!=='application/octet-stream') {
          return send(res,403,{error:'仅允许从当前工作台添加素材。'})
        }
        return send(res,200,await addMaterial(view.doc,query.get('name'),req,checkScope,view.workspace))
      }
      if (req.method!=='POST'||req.headers.origin!==app.origin||
        req.headers['content-type']?.split(';')[0]!=='application/json') return send(res,403,{error:'仅允许从当前工作台操作。'})
      const preview=route==='previewlink' || route==='readpreview' || route==='imagewindow'
      const source=preview && {key,view,doc:view.doc,path:view.doc.path,revision:view.doc.synced,scope:materialScope(view)}
      const body=await payload(req)
      if (!currentPage(app,key,view)) return send(res,404,{error:'请从 Forma 菜单重新打开文档。'})
      if (source && (source.doc!==view.doc || source.path!==view.doc.path || source.revision!==view.doc.synced ||
          source.scope!==materialScope(view))) {
        return send(res,404,{error:'预览已过期。'})
      }
      if (route==='previewlink' || route==='readpreview') {
        let file,context
        if (route==='readpreview') {
          const pending=windows.get(key)
          if (!pending || pending.ticket!==body.ticket || pending.view!==view || !currentPreview(view,pending)) {
            throw new Failure('预览已过期，请在正文中重新打开链接。',404)
          }
          windows.delete(key)
          file=pending.file
          context={documentId:view.doc.id,version:pending.version}
        } else {
          file=previewLink(view,body)
          // Keep Markdown and its navigation stack inside the workbench.
          if (body.window===true && app.notify && file.kind!=='markdown' && !body.source) {
            if (file.kind==='image') {
              await app.request(view,'imagewindow',{documentId:body.documentId,imageId:file.id},key)
            } else {
              // The private menu channel receives a one-use ticket, never a
              // path to open. No workbench state or chat is loaded by the reader.
              const ticket=randomBytes(24).toString('base64url')
              windows.set(key,{...source,ticket,file,version:body.version})
              setTimeout(()=>{
                if (windows.get(key)?.ticket===ticket) windows.delete(key)
              },30000).unref()
              app.notify({event:'fileWindow',fileName:file.name,url:app.origin+'/d/'+key+'/reader.html?id='+ticket})
            }
            return send(res,200,{opened:true})
          }
        }
        if (file.kind!=='html') return send(res,200,{...file,...context})
        for (const [url,frame] of frames) if (frame.key===key) frames.delete(url)
        const url='/preview/'+randomBytes(24).toString('base64url')
        frames.set(url,{...source,version:context?.version ?? body.version,text:file.text})
        setTimeout(()=>frames.delete(url),15000).unref()
        return send(res,200,{kind:file.kind,name:file.name,url,...context})
      }
      return send(res,200,withComments(await app.pageRequest(view,key,route,body)))
    } catch(error) {
      if (res.destroyed) return
      const out={error:describe(error)}
      if (error.status===409 && view && !material) try { out.state=await app.pageState(view,key,false) } catch {}
      send(res,error.status||500,out)
    }
  })
  server.requestTimeout=15000
  const port=app.addresses.port ?? preferredPort
  await new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(port,'127.0.0.1',()=>{
      server.off('error',reject)
      resolve()
    })
  })
  try { app.addresses.pin(server.address().port) }
  catch (error) { server.close(); throw error }
  app.origin='http://127.0.0.1:'+app.addresses.port
  return server
}
