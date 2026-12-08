import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { AgentContext } from '@credo-ts/core'

import { FabricVdrAnonCredsRegistry, type FabricVdrClient, FabricVdrError, mintObjectId } from '../src/index.js'

const context = {} as AgentContext
const did = 'did:vdr:018f6c02-3a5e-7cbb-9d3e-5f2a4b6c8d0e'
const registryId = mintObjectId(did, 'v1', 'REV_REG_DEF')

/** A client that answers evaluate calls from a table and refuses everything else as NOT_FOUND. */
function readOnlyClient(answers: Record<string, unknown>): FabricVdrClient {
  return {
    async evaluate(name: string, args: string[]) {
      const key = `${name} ${args[0]}`
      if (!(key in answers)) throw new FabricVdrError(`${name}: evaluate refused: not found`, 'NOT_FOUND')
      return JSON.stringify(answers[key])
    },
  } as unknown as FabricVdrClient
}

const revision = (version: number, timestamp: string, revocationList: number[], deleted = false) => ({
  txId: `tx${version}`,
  timestamp,
  deleted,
  revocationList,
  currentAccumulator: `accumulator ${version}`,
  version,
})

const history = [
  revision(0, '2026-12-07T10:00:00Z', [0, 0, 0]),
  revision(1, '2026-12-07T10:00:10Z', [0, 1, 0]),
  revision(2, '2026-12-07T10:00:20Z', [0, 1, 1], true),
  revision(3, '2026-12-07T10:00:30Z', [1, 1, 0]),
]
const seconds = (iso: string) => Date.parse(iso) / 1000

test('a status list is the last revision written at or before the asked time', async () => {
  const registry = new FabricVdrAnonCredsRegistry(readOnlyClient({ [`getRevRegEntryHistory ${registryId}`]: history }))

  const atV1 = await registry.getRevocationStatusList(context, registryId, seconds('2026-12-07T10:00:15Z'))
  assert.deepEqual(atV1.revocationStatusList?.revocationList, [0, 1, 0])
  assert.deepEqual(atV1.revocationStatusListMetadata, { version: 1, txId: 'tx1' })

  // v2 is marked deleted, so the list stays at v1 until v3 is written.
  const afterDeleted = await registry.getRevocationStatusList(context, registryId, seconds('2026-12-07T10:00:25Z'))
  assert.equal(afterDeleted.revocationStatusListMetadata.version, 1)

  const now = await registry.getRevocationStatusList(context, registryId, seconds('2026-12-07T11:00:00Z'))
  assert.equal(now.revocationStatusListMetadata.version, 3)
  assert.equal(now.revocationStatusList?.timestamp, seconds('2026-12-07T10:00:30Z'))
  assert.equal(now.revocationStatusList?.issuerId, did)

  const tooEarly = await registry.getRevocationStatusList(context, registryId, seconds('2026-12-07T09:59:59Z'))
  assert.equal(tooEarly.resolutionMetadata.error, 'notFound')
  assert.equal(tooEarly.revocationStatusList, undefined)
})

test('a missing object resolves as notFound, a v2 definition as unsupported', async () => {
  const registry = new FabricVdrAnonCredsRegistry(readOnlyClient({}))

  const missing = await registry.getCredentialDefinition(context, mintObjectId(did, 'v1', 'PUBLIC_CRED_DEF'))
  assert.equal(missing.resolutionMetadata.error, 'notFound')

  const v2 = await registry.getRevocationRegistryDefinition(context, mintObjectId(did, 'v2', 'REV_REG_DEF'))
  assert.equal(v2.resolutionMetadata.error, 'unsupportedAnonCredsMethod')
})

test('a schema keeps its v2 path and comes back in the shape Credo expects', async () => {
  const schemaId = mintObjectId(did, 'v2', 'SCHEMA')
  const record = { issuerId: did, name: 'Diploma', version: '1.0', attrNames: ['name', 'degree'], createdAt: '2026-12-07T10:00:00Z' }
  const registry = new FabricVdrAnonCredsRegistry(readOnlyClient({ [`getSchema ${schemaId}`]: record }))

  const { schema, schemaMetadata, resolutionMetadata } = await registry.getSchema(context, schemaId)
  assert.deepEqual(resolutionMetadata, {})
  assert.deepEqual(schema, { issuerId: did, name: 'Diploma', version: '1.0', attrNames: ['name', 'degree'] })
  assert.deepEqual(schemaMetadata, { createdAt: '2026-12-07T10:00:00Z' })
})
