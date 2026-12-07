import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

import { createVdrAgent } from '../demo/agent.js'
import { type FabricVdrClient, mintObjectId, parseObjectId } from '../src/index.js'
import { connectAs } from './live.js'

let client: FabricVdrClient
let agent: Awaited<ReturnType<typeof createVdrAgent>>
let did: string
let schemaId: string

before(async () => {
  client = await connectAs(1)
  agent = await createVdrAgent('live-test', client)
})

after(async () => {
  await agent.shutdown()
  client.close()
})

test('an agent writes its DID to the VDR and resolves it back', async () => {
  const created = await agent.dids.create({ method: 'vdr' })
  assert.equal(created.didState.state, 'finished', JSON.stringify(created.didState))
  did = created.didState.did as string

  const resolved = await agent.dids.resolve(did, { useCache: false })
  assert.equal(resolved.didResolutionMetadata.error, undefined, resolved.didResolutionMetadata.message)
  const [key] = resolved.didDocument?.verificationMethod ?? []
  assert.equal(key.id, `${did}#key-1`)
  assert.equal(key.type, 'JsonWebKey2020')
  assert.deepEqual(resolved.didDocument?.assertionMethod, [`${did}#key-1`])
})

test('the agent registers a schema, signed with its DID key, and reads it back', async () => {
  const schema = { issuerId: did, name: 'Diploma', version: '1.0', attrNames: ['name', 'degree', 'year'] }
  const { schemaState, registrationMetadata } = await agent.modules.anoncreds.registerSchema({ schema, options: {} })
  assert.equal(schemaState.state, 'finished', JSON.stringify(schemaState))
  schemaId = schemaState.schemaId as string
  assert.deepEqual(parseObjectId(schemaId), { issuerDid: did, version: 'v2', type: 'SCHEMA' })
  assert.ok(Number(registrationMetadata.block) > 0)

  const resolved = await agent.modules.anoncreds.getSchema(schemaId)
  assert.deepEqual(resolved.schema, schema)
})

test('a missing schema resolves as notFound, a v2 definition as unsupported', async () => {
  const missing = await agent.modules.anoncreds.getSchema(mintObjectId(did, 'v2', 'SCHEMA'))
  assert.equal(missing.resolutionMetadata.error, 'notFound')

  const v2 = await agent.modules.anoncreds.getCredentialDefinition(mintObjectId(did, 'v2', 'PUBLIC_CRED_DEF'))
  assert.equal(v2.resolutionMetadata.error, 'unsupportedAnonCredsMethod')
})

test('the chaincode refuses a token signed with a key that is not in the DID document', async () => {
  const other = await createVdrAgent('live-test-other', client)
  try {
    // The forger claims the issuer DID locally, but signs with a key of its own.
    const { keyId } = await other.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })
    await other.dids.import({ did, keys: [{ didDocumentRelativeKeyId: '#key-1', kmsKeyId: keyId }] })
    const { schemaState } = await other.modules.anoncreds.registerSchema({
      schema: { issuerId: did, name: 'Forged', version: '1.0', attrNames: ['x'] },
      options: {},
    })
    assert.equal(schemaState.state, 'failed')
    assert.match(schemaState.state === 'failed' ? schemaState.reason : '', /createSchema: endorsement refused: .*invalid jwt signature/)
  } finally {
    await other.shutdown()
  }
})
