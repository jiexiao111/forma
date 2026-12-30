import test from 'node:test'
import assert from 'node:assert/strict'
import { SidebarChecks } from '../service/sidebar-session.mjs'

test('only the matching private reply can identify a sidebar, even with replies out of order',async()=>{
  const calls=[]
  const checks=new SidebarChecks(event=>calls.push(event))
  const choices=[{id:'one',project:'A',title:'文档'}]
  const first=checks.request({url:'pageA',choices})
  const second=checks.request({url:'pageB',choices})
  const [a,b]=calls.map(e=>e.sidebar.token)
  assert.notEqual(a,b)
  assert.equal(calls[0].event,'checkSidebar')
  assert.equal(calls[0].sidebar.url,'pageA')
  checks.finish({token:'no-match',result:'matched',threadId:'one'})
  checks.finish({token:b,result:'matched',threadId:'outside'})
  checks.finish({token:b,result:'matched',threadId:'one'})
  checks.finish({token:a,result:'matched',threadId:'one'})
  assert.deepEqual(await first,{threadId:'one'})
  assert.deepEqual(await second,{reason:'unavailable'})
})

test('only a Files launch asks for the main window without requiring a visible web panel',async()=>{
  const calls=[]
  const checks=new SidebarChecks(event=>calls.push(event))
  const choices=[{id:'one',project:null,title:'草稿'}]
  const files=checks.request({fileLaunch:true,choices})
  const {sidebar}=calls[0]
  assert.equal(sidebar.fileLaunch,true)
  assert.equal(sidebar.url,undefined)
  checks.finish({token:sidebar.token,result:'matched',threadId:'one'})
  assert.deepEqual(await files,{threadId:'one'})
})

test('the private bridge forwards only known failure reasons and drops any supplied chat ID',async()=>{
  const request={url:'pageA',choices:[{id:'one',project:'A',title:'文档'}]}
  let result
  const checks=new SidebarChecks(({sidebar})=>checks.finish({token:sidebar.token,result,threadId:'one'}))
  for (result of ['background','window','panel','timeout','permission','ambiguous','unavailable','inactive']) {
    assert.deepEqual(await checks.request(request),{reason:result})
  }
  result='unexpected reply containing one'
  assert.deepEqual(await checks.request(request),{reason:'unavailable'})
})

test('the private bridge distinguishes a timeout from a broken pipe',async()=>{
  const checks=new SidebarChecks(()=>{},5)
  const request={url:'pageA',choices:[]}
  assert.deepEqual(await checks.request(request),{reason:'timeout'})
  const stopped=new SidebarChecks(()=>{throw Error('closed')})
  assert.deepEqual(await stopped.request(request),{reason:'unavailable'})
})
