import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mintObjectId, parseObjectId, transactionDigest, uuidv7, vdrIdentifierRegex } from '../src/index.js'

test('txd matches the chaincode: length-prefixed UTF-8, SHA-256, base64url', () => {
  // Expected value computed independently (Python: struct.pack('>I', len) + bytes, hashlib.sha256).
  const digest = transactionDigest('createSchema', ['did:vdr:x/anoncreds/v2/SCHEMA/1', 'Név', '1.0', '["a"]'])
  assert.equal(digest, 'icbLNoyVKq8GqAwigirUyTaZBSq-GdjFJihWNPw7txM')
  assert.notEqual(transactionDigest('m', ['ab', 'c']), transactionDigest('m', ['a', 'bc']))
})

test('uuidv7 has the version and variant bits and leads with the time', () => {
  const id = uuidv7()
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const ms = Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
  assert.ok(Math.abs(ms - Date.now()) < 5_000)
})

test('the registry claims VDR DIDs and their object identifiers, nothing else', () => {
  const did = 'did:vdr:018f6c02-3a5e-7cbb-9d3e-5f2a4b6c8d0e'
  const credDefId = mintObjectId(did, 'v1', 'PUBLIC_CRED_DEF')
  assert.ok(vdrIdentifierRegex.test(did))
  assert.ok(vdrIdentifierRegex.test(credDefId))
  assert.ok(vdrIdentifierRegex.test(mintObjectId(did, 'v2', 'SCHEMA')))
  assert.deepEqual(parseObjectId(credDefId), { issuerDid: did, version: 'v1', type: 'PUBLIC_CRED_DEF' })
  assert.ok(!vdrIdentifierRegex.test('did:indy:sovrin:WgWxqztrNooG92RXvxSTWv'))
  assert.ok(!vdrIdentifierRegex.test(`${did}/anoncreds/v3/SCHEMA/018f6c06-4d13-7b58-b0e2-3a91c4d7e2f0`))
  assert.ok(!vdrIdentifierRegex.test(`${did}/anoncreds/v1/SCHEMA/not-a-uuid`))
})
