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
