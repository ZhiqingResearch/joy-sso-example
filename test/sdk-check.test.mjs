import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { findSdkFingerprint } from '../dist/modules/joy/sdk-check.js'

test('setup fingerprints the SDK initializer without running the script and rejects ambiguous builds', () => {
  const fn = 'function start(){return {autoLogin, setCsrfHeaders, selectAccount, logoutMode, complete}}'
  const source = `throw Error("must not run"); const header='X-Joy-Logout-Mode'; ${fn} window.JoySSO={init:start};`
  assert.equal(findSdkFingerprint(source), createHash('sha256').update(fn).digest('hex'))
  assert.equal(findSdkFingerprint(fn), undefined)
  assert.equal(findSdkFingerprint(source.replace('selectAccount', 'other')), undefined)
  assert.equal(findSdkFingerprint(source + fn), undefined)
})
