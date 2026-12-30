import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkTransition, parsePin, signer } from '../scripts/signing.mjs'

const pin='0123456789ABCDEF0123456789ABCDEF01234567'
const other='B'.repeat(40)
const adhoc={app:null,helper:null}
const local={app:pin,helper:pin}
const replaced={app:other,helper:other}

test('the signing pin is one full certificate fingerprint, never a display name or signing option',()=>{
  assert.equal(parsePin(pin),pin)
  assert.equal(parsePin(pin.toLowerCase()+'\n'),pin)
  for (const raw of ['', '-', 'Forma', pin.slice(1), pin+'0', 'X'+pin.slice(1),
    ' '+pin, pin+' ', pin+'\n\n', pin+'\n'+other, pin+'\0']) {
    assert.throws(()=>parsePin(raw),JSON.stringify(raw))
  }
})

test('an ad hoc installation may adopt a pinned identity only by explicit migration',()=>{
  assert.doesNotThrow(()=>checkTransition(adhoc,adhoc,null))
  assert.doesNotThrow(()=>checkTransition(adhoc,local,pin,true))
  assert.doesNotThrow(()=>checkTransition(local,local,pin))
  assert.doesNotThrow(()=>checkTransition(local,local,pin,true))
  assert.throws(()=>checkTransition(adhoc,local,pin))
  assert.throws(()=>checkTransition(adhoc,local,null,true))
  assert.throws(()=>checkTransition(adhoc,replaced,pin,true))
  assert.throws(()=>checkTransition(adhoc,adhoc,pin))
})

test('losing or replacing a pin cannot change an installed identity even during migration',()=>{
  for (const migrate of [false,true]) {
    assert.throws(()=>checkTransition(local,local,null,migrate))
    assert.throws(()=>checkTransition(local,local,other,migrate))
    assert.throws(()=>checkTransition(local,adhoc,null,migrate))
    assert.throws(()=>checkTransition(local,adhoc,pin,migrate))
    assert.throws(()=>checkTransition(local,replaced,pin,migrate))
    assert.throws(()=>checkTransition(local,replaced,other,migrate))
  }
})

test('a mixed app and helper identity blocks installation on either side of the update',()=>{
  for (const mixed of [{app:pin,helper:null},{app:null,helper:pin},
    {app:pin,helper:other},{app:other,helper:pin}]) {
    assert.throws(()=>checkTransition(adhoc,mixed,pin,true))
    assert.throws(()=>checkTransition(mixed,local,pin,true))
    assert.throws(()=>checkTransition(local,mixed,pin))
    assert.throws(()=>checkTransition(mixed,local,pin))
  }
})

test('signer distinguishes a verified ad hoc signature from a modified executable',
  {skip:process.platform!=='darwin'},t=>{
    const dir=mkdtempSync(join(tmpdir(),'forma-signing-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    const file=join(dir,'test helper')
    const marker='Forma test payload'
    execFileSync('/usr/bin/xcrun',['--sdk','macosx','clang','-x','c','-','-o',file],
      {input:'const char payload[]="'+marker+'"; int main(void){return 0;}'})
    execFileSync('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',file],{stdio:'pipe'})
    assert.equal(signer(file),null)
    const bytes=readFileSync(file)
    const offset=bytes.indexOf(marker)
    assert.notEqual(offset,-1)
    bytes[offset]^=1
    writeFileSync(file,bytes)
    assert.throws(()=>signer(file))
  })
