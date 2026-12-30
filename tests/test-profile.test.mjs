import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {copyFileSync,cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

function fixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'forma-profile-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const home=join(root,'forma-test-'+randomUUID()), service=join(root,'resources/service')
  mkdirSync(home)
  writeFileSync(join(home,'.menu.lock'),'')
  cpSync(new URL('../service',import.meta.url),service,{recursive:true})
  cpSync(new URL('../web',import.meta.url),join(root,'resources/web'),{recursive:true})
  for(const file of ['profile.mjs','file-sync.mjs']) {
    copyFileSync(new URL('../scripts/test-'+file,import.meta.url),join(service,file))
  }
  const outside=join(root,'external.md')
  writeFileSync(outside,'outside')
  const run=(code,permissions=true)=>spawnSync(process.execPath,[
    ...(permissions ? ['--permission','--allow-fs-read='+join(root,'resources'),'--allow-fs-read='+home,'--allow-fs-write='+home] : []),
    '--input-type=module','-e',code
  ],{cwd:service,env:{HOME:home,FORMA_HOME:home,TMPDIR:home,OUTSIDE:outside},encoding:'utf8',timeout:8000})
  return {run,home,outside}
}

test('the test profile requires restricted file access, even with a matching temporary home',t=>{
  const {run}=fixture(t)
  const result=run("import './profile.mjs'",false)
  assert.notEqual(result.status,0)
  assert.match(result.stderr,/Forma Test 需要独立/)
})

test('only the disposable library can be opened and edited, with no Codex projects or agent socket',
  {skip:!process.allowedNodeEnvironmentFlags.has('--permission')}, t=>{
    const {run,home,outside}=fixture(t)
    const result=run(`
      import assert from 'node:assert/strict'
      import {writeFileSync} from 'node:fs'
      import {Workbench} from './workbench.mjs'
      import {home,options,enableAgent,defaultPort} from './profile.mjs'
      assert.equal(defaultPort,0)
      assert.equal(enableAgent,false)
      const app=new Workbench({home,...options()})
      assert.deepEqual(await app.bridge.projects(),[])
      await assert.rejects(app.bridge.create(),/Forma Test/)
      const {folders}=await app.command({action:'allFiles'})
      assert.equal(folders.length,1)
      assert.deepEqual(folders[0].documents,['测试文档.md'])
      await assert.rejects(app.command({action:'open',path:process.env.OUTSIDE}))
      assert.throws(()=>writeFileSync(process.env.OUTSIDE,'changed'),{code:'ERR_ACCESS_DENIED'})
      await app.command({action:'setDefaultSessionMode',mode:'ordinary'})
      const [doc]=app.library.index
      assert.equal(doc.path,home+'/Drafts/测试文档/测试文档.md')
      const record=app.library.open({docId:doc.id})
      record.save({version:record.state().version,text:'updated'})
      await app.close()
    `)
    assert.equal(result.status,0,result.stderr)
    assert.equal(readFileSync(outside,'utf8'),'outside')
    assert.equal(readFileSync(join(home,'Drafts/测试文档/测试文档.md'),'utf8'),'updated')
    assert.equal(JSON.parse(readFileSync(join(home,'default-session-mode.json'),'utf8')),'ordinary')
})
