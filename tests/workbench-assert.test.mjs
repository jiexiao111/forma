import test from 'node:test'
import assert from 'node:assert/strict'
import check from './workbench-assert.mjs'

test('a sidebar wrapper differs from its view without inspecting or retaining the workbench',()=>{
  let reads=0
  const view={get workspace(){ reads++; return {view} }}
  const sidebar=Object.create(view)
  check.equal(view,view)
  check.notEqual(sidebar,view)
  for (const compare of [
    ()=>check.equal(sidebar,view),
    ()=>check.strictEqual(view,sidebar),
    ()=>check.strict.equal(sidebar,view),
    ()=>check.equal(view,null),
    ()=>check.equal(undefined,view),
    ()=>check.notEqual(view,view),
    ()=>check.notStrictEqual(view,view)
  ]) {
    assert.throws(compare,error=>{
      assert.equal(error.code,'ERR_ASSERTION')
      assert.equal(typeof error.actual,'boolean')
      assert.equal(typeof error.expected,'boolean')
      assert.match(error.message,/reference/)
      return true
    })
  }
  assert.equal(reads,0)
})

test('workbench checks preserve messages, scalar diagnostics and deep comparisons',()=>{
  assert.throws(()=>check.equal({},{},'wrong view'),/wrong view/)
  assert.throws(()=>check.equal(1,2),{actual:1,expected:2})
  check.equal(NaN,NaN)
  check.notEqual(-0,0)
  check.deepEqual({id:1},{id:1})
  assert.throws(()=>check.deepEqual({id:1},{id:2}),{code:'ERR_ASSERTION'})
  assert.notEqual(check.equal,assert.equal)
})
