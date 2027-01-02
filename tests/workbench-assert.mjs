import strict from 'node:assert/strict'

// A view's getters lead back into the workbench. On a reference mismatch,
// Node can expand hundreds of thousands of lines and allocate a diff trace
// outside the JS heap. Keep both operands out of the assertion error.
const reference=value=>value!==null && (typeof value==='object' || typeof value==='function')

function identity(method,same) {
  return function check(actual,expected,message) {
    if (arguments.length<2 || !(reference(actual) || reference(expected))) return method(...arguments)
    strict.equal(Object.is(actual,expected),same,message ?? (same ?
      'Expected the same reference' : 'Expected different references'))
  }
}

const equal=identity(strict.equal,true)
const notEqual=identity(strict.notEqual,false)

// Keep the built-in assert module untouched for other tests in this process.
const assert=Object.assign(strict.bind(null),strict,{equal,notEqual,strictEqual:equal,notStrictEqual:notEqual})
assert.strict=assert
export default assert
