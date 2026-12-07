import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { AgentContext } from '@credo-ts/core'

import {
  HttpTailsFileService,
  mintObjectId,
  parseObjectId,
  transactionDigest,
  uuidv7,
  vdrIdentifierRegex,
} from '../src/index.js'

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

test('the tails server serves a published file by its hash, and nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tails-'))
  const service = new HttpTailsFileService({ tailsDirectoryPath: dir, publishDirectory: join(dir, 'published') })
  const baseUrl = await service.listen()
  try {
    const tailsHash = '4Fdn8z3mqkPZ7sYK2qXv1sZ8tXyS1Lk5oUH3uN4gWcRe'
    await writeFile(join(dir, 'local-tails'), 'tails bytes')
    const definition = { value: { tailsLocation: join(dir, 'local-tails'), tailsHash } }
    const { tailsFileUrl } = await service.uploadTailsFile(
      {} as AgentContext,
      { revocationRegistryDefinition: definition } as Parameters<HttpTailsFileService['uploadTailsFile']>[1]
    )
    assert.equal(tailsFileUrl, `${baseUrl}/${tailsHash}`)
    assert.equal(await (await fetch(tailsFileUrl)).text(), 'tails bytes')
    assert.equal((await fetch(`${baseUrl}/0OIl`)).status, 404) // not base58
    assert.equal((await fetch(`${baseUrl}/..%2Flocal-tails`)).status, 404)
    assert.equal((await fetch(`${baseUrl}/${tailsHash.slice(1)}`)).status, 404)
  } finally {
    await service.close()
    await rm(dir, { recursive: true, force: true })
  }
})
