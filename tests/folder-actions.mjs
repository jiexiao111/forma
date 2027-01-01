import {randomUUID} from 'node:crypto'

// Start tests that rely on an existing ordinary draft with an explicit
// document. Reopening a thread should never be what creates the fixture.
export async function openDraft(app,threadId=randomUUID()) {
  app.library.newDocument(threadId)
  await app.fromThread({action:'open',threadId})
  return app.current
}

// Drive the same two messages as the native picker in tests that deliberately
// move an existing session to a different folder.
export const decideFolder=(app,confirmation,choice)=>app.command({
  action:'resolveFolder',decision:{token:confirmation.token,choice}
})

export async function bind(app,path) {
  const result=await app.command({action:'bindFolder',docId:app.current.task.id,path})
  if (result.confirmation) return decideFolder(app,result.confirmation,'rebind')
  return result
}
