import {randomUUID} from 'node:crypto'
import {dirname,join,isAbsolute,normalize} from 'node:path'
import {readFileSync} from 'node:fs'
import {Failure} from './failure.mjs'
import {updateCatalog,validateCatalog} from './file-catalog.mjs'

const invalid=()=>new Failure('无法唯一核对工作台、会话和文档关联，已保留原始数据。请检查本地索引。',500)
const validId=id=>typeof id==='string' && id && !/[\\/:\0]/.test(id) && id!=='.' && id!=='..'
const pathOK=p=>typeof p==='string' && isAbsolute(p) && normalize(p)===p

// A record holds file revisions or connection credentials. Its ID never
// identifies a sidebar. Multiple historical credentials may share a record,
// including the original Codex working directory, but never a selection.
function selection(item,drafts) {
  if (item.workspace) return item.workspace
  const folder=item.path ? dirname(item.path) : drafts
  return {folder,single:true,activeId:item.path ? item.id : null,members:item.path ? [item.id] : []}
}

function encode(board) {
  const {workspace, ...identity}=board
  const {folder,activeId,single,display,...access}=workspace
  return {...identity,folder:single ? null : folder,documentId:display?.document ?? activeId ?? null,
    ...(single ? {base:folder} : {}),...(display ? {editor:display} : {}),access}
}

function decode({folder,documentId,base,access,editor,...board}) {
  if (!pathOK(folder ?? base) || !Array.isArray(access?.members) ||
      !access.members.every(validId) || documentId!==null && !validId(documentId) ||
      editor && editor.document!==documentId) throw invalid()
  const workspace={...access,folder:folder ?? base,activeId:editor ? null : documentId,
    ...(folder===null ? {single:true} : {}),...(editor ? {display:editor} : {})}
  return {...board,workspace}
}

function register(map,ids,b) {
  if (!validId(b.threadId) || !validId(b.id) || ids.has(b.id) || map.has(b.threadId) ||
      !['ordinary','readonly'].includes(b.kind)) throw invalid()
  map.set(b.threadId,b)
  ids.add(b.id)
}

// Materialize only the last foreground selection for local menus. Pinned
// pages and the Skill always look up their own workbench by thread ID.
function project(item,boards) {
  const ordinary=boards.filter(row=>row.kind==='ordinary').map(row=>row.threadId)
  item.threadIds=boards.map(row=>row.threadId)
  if (ordinary.length) item.ordinaryThreadId=ordinary[0]
  if (ordinary.length>1) item.ordinaryThreadIds=ordinary
  if (boards.length) item.workspace=boards[0].workspace
}

export function loadStore(raw,home) {
  const boards=new Map(), ids=new Set(), records=new Map(), byRecord=new Map()
  const legacy=Array.isArray(raw)
  if (!legacy && (raw?.version!==2 || !Array.isArray(raw.records) || !Array.isArray(raw.workbenches) ||
      !Array.isArray(raw.local) || !raw.catalog)) throw invalid()
  const index=legacy ? raw : raw.records
  for (const item of index) {
    if (!validId(item?.id) || records.has(item.id) || !legacy &&
        ['workspace','threadIds','ordinaryThreadId','ordinaryThreadIds'].some(k=>Object.hasOwn(item,k))) throw invalid()
    records.set(item.id,item)
  }
  const originalCatalog=legacy && updateCatalog(undefined,[],index)
  if (legacy) {
    const saved=[]
    for (const item of index) {
      let data
      if (!item.threadIds || item.threadIds.length || item.ordinaryThreadId || item.workspace) {
        try { data=JSON.parse(readFileSync(join(home,'Records',item.id+'.json'),'utf8')) }
        catch (e) { if (e.code!=='ENOENT') throw invalid() }
      }
      const sessions=data?.sessions ?? []
      if (!Array.isArray(sessions)) throw invalid()
      const known=new Set(item.threadIds ?? sessions.map(s=>s.id))
      if (sessions.length!==known.size || sessions.some(s=>!known.has(s.id) ||
          s.kind==='ordinary' && s.id!==item.ordinaryThreadId && !item.ordinaryThreadIds?.includes(s.id)) ||
          item.ordinaryThreadId && !sessions.some(s=>s.id===item.ordinaryThreadId && s.kind==='ordinary')) throw invalid()
      if (data?.lastOrdinary && !known.size && item.workspace) saved.push([data.lastOrdinary,item])
      const ordered=sessions.slice().sort((a,b)=>Number(b.id===data?.current)-Number(a.id===data?.current))
      const rows=ordered.map(s=>{
        const workspace={...selection(item,join(home,'Drafts'))}
        if (workspace.display?.threadId!==s.id) delete workspace.display
        const board={id:randomUUID(),threadId:s.id,kind:s.kind==='ordinary'?'ordinary':'readonly',recordId:item.id,workspace}
        register(boards,ids,board)
        return board
      })
      project(item,rows)
    }
    // Old versions parked a directory under a different record on every
    // switch. Recover only the authenticated user's own review scope.
    const parked=new Map()
    for (const [id,item] of saved) {
      const board=boards.get(id), old=item.workspace
      if (board?.kind!=='ordinary' || old.single || old.closed || old.folder===board.workspace.folder) continue
      const history=board.workspace.history ??= []
      if (!history.some(row=>row.folder===old.folder)) {
        const {display,history:unused,...location}=old
        history.push({...location,activeId:null,scopeOwner:old.scopeOwner ?? item.id})
      }
      // A split editor may inherit a review scope from an older record.
      // Its held document still points at the parked record's own ID.
      parked.set(item.id,{threadId:id,grant:old})
      if (!item.path) records.delete(item.id)
      delete item.workspace
    }
    for (const board of boards.values()) {
      const {display}=board.workspace
      if (!display?.task) continue
      const prior=index.find(item=>item.id===display.task)
      const file=records.get(display.document)
      const savedEditor=parked.get(display.task)
      const grant=savedEditor?.threadId===board.threadId ? savedEditor.grant : prior?.workspace
      if (file?.path && (grant?.members.includes(file.id) || file.id===display.task)) {
        board.workspace.display={document:file.id,threadId:board.threadId,folder:grant?.folder ?? dirname(file.path),bound:!!grant && !grant.single}
      } else delete board.workspace.display
    }
    for (const item of records.values()) {
      const primary=boards.get(item.threadIds[0])
      if (primary) item.workspace=primary.workspace
    }
  } else {
    for (const item of raw.local) {
      const record=records.get(item.recordId)
      if (!record || record.workspace) throw invalid()
      record.workspace=decode(item).workspace
    }
    for (const row of raw.workbenches) {
      const board=decode(row)
      if (!records.has(board.recordId) || records.get(board.recordId).workspace) throw invalid()
      register(boards,ids,board)
      if (!byRecord.has(board.recordId)) byRecord.set(board.recordId,[])
      byRecord.get(board.recordId).push(board)
    }
    for (const item of index) project(item,byRecord.get(item.id) ?? [])
  }
  const catalog=legacy ? originalCatalog : validateCatalog(raw.catalog)
  return {index:[...records.values()],boards,catalog}
}

export function snapshotStore(index,boards,catalog) {
  const records=[],workbenches=[],local=[]
  for (const item of index) {
    const {workspace,threadIds,ordinaryThreadId,ordinaryThreadIds,...record}=item
    records.push(record)
    if (!threadIds?.length && workspace) local.push(encode({recordId:item.id,workspace}))
    for (const thread of threadIds ?? []) {
      const board=boards.get(thread)
      if (!board || board.recordId!==item.id) throw invalid()
      workbenches.push(encode(board))
    }
  }
  return {version:2,records,workbenches,local,catalog}
}

// Build the complete next snapshot before committing. A focus change only
// reorders references. A selection belongs to exactly one thread, even if
// two readers started with the same file and credential directory.
export function planStore(library,index,{source,threadId,workspace,catalog,patches}={}) {
  const boards=new Map(), ids=new Set()
  const previous=new Map(library.index.map(row=>[row.id,row]))
  for (const record of index) {
    const prior=previous.get(record.id)
    for (const id of record.threadIds ?? []) {
      const old=library.boards.get(id)
      const kind=record.ordinaryThreadId===id || record.ordinaryThreadIds?.includes(id) ? 'ordinary':'readonly'
      const fresh=!old || old.recordId!==record.id
      const foreground=record.threadIds[0]===id
      let binding=fresh ? selection(record,library.localDraftsPath) : old.workspace
      if (patches?.has(old)) binding=patches.get(old).workspace
      else if (threadId===id) binding=workspace
      else if (!threadId && foreground && record.workspace && record.workspace!==prior?.workspace) binding=record.workspace
      if (fresh && binding.display?.threadId!==id && binding.display) {
        binding={...binding,display:undefined}
      }
      const board={id:fresh ? randomUUID() : old.id,threadId:id,recordId:record.id,kind,workspace:binding}
      register(boards,ids,board)
    }
  }
  // Only workbenches with the same review authorization share additions.
  // A directory match alone is insufficient.
  if (threadId && workspace && !workspace.single) {
    const own=boards.get(threadId)
    const prior=library.boards.get(threadId)?.workspace
    const members=new Set(workspace.members)
    const removed=new Set(prior?.folder===workspace.folder ? prior.members.filter(id=>!members.has(id)) : [])
    const peers=[...boards.values()].filter(({workspace:w,recordId})=>!w.single && !w.closed &&
      w.folder===workspace.folder && (w.scopeOwner ?? recordId)===(workspace.scopeOwner ?? own.recordId))
    for (const {workspace:w} of peers) for (const id of w.members) if (!removed.has(id)) members.add(id)
    for (const board of peers) if (removed.size || members.size!==board.workspace.members.length) {
      board.workspace={...board.workspace,members:[...members]}
    }
  }
  catalog??=updateCatalog(library.catalog,[...library.index,...library.boards.values()],[...index,...boards.values()],source)
  return {boards,catalog,raw:snapshotStore(index,boards,catalog)}
}
