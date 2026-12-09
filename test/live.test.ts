import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { BasicTailsFileService, dateToTimestamp } from '@credo-ts/anoncreds'

import { createVdrAgent, type VdrAgent } from '../demo/agent.js'
import { raceRevocations } from '../demo/race.js'
import { type FabricVdrClient, HttpTailsFileService, mintObjectId, parseObjectId } from '../src/index.js'
import { connectAs } from '../demo/network.js'

let workDir: string
let client: FabricVdrClient
let tails: HttpTailsFileService
let issuer: VdrAgent
let did: string
let schemaId: string
let credentialDefinitionId: string
const registries: string[] = []

before(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'credo-fabric-vdr-'))
  client = await connectAs(1)
  tails = new HttpTailsFileService({
    tailsDirectoryPath: join(workDir, 'issuer', 'tails'),
    publishDirectory: join(workDir, 'published'),
  })
  await tails.listen()
  issuer = await createVdrAgent('live-issuer', client, { dataDirectory: join(workDir, 'issuer'), tailsFileService: tails })
})

after(async () => {
  await issuer?.shutdown()
  await tails?.close()
  client?.close()
  await rm(workDir, { recursive: true, force: true })
})

const now = () => dateToTimestamp(new Date())
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100 - (Date.now() % 1000)))

test('an agent writes its DID to the VDR and resolves it back', async () => {
  const created = await issuer.dids.create({ method: 'vdr' })
  assert.equal(created.didState.state, 'finished', JSON.stringify(created.didState))
  did = created.didState.did as string

  const resolved = await issuer.dids.resolve(did, { useCache: false })
  assert.equal(resolved.didResolutionMetadata.error, undefined, resolved.didResolutionMetadata.message)
  const [key] = resolved.didDocument?.verificationMethod ?? []
  assert.equal(key.id, `${did}#key-1`)
  assert.equal(key.type, 'JsonWebKey2020')
  assert.deepEqual(resolved.didDocument?.assertionMethod, [`${did}#key-1`])
})

test('the agent registers a schema, signed with its DID key, and reads it back', async () => {
  const schema = { issuerId: did, name: 'Diploma', version: '1.0', attrNames: ['name', 'degree', 'year'] }
  const { schemaState, registrationMetadata } = await issuer.modules.anoncreds.registerSchema({ schema, options: {} })
  assert.equal(schemaState.state, 'finished', JSON.stringify(schemaState))
  schemaId = schemaState.schemaId as string
  assert.deepEqual(parseObjectId(schemaId), { issuerDid: did, version: 'v2', type: 'SCHEMA' })
  assert.ok(Number(registrationMetadata.block) > 0)

  const resolved = await issuer.modules.anoncreds.getSchema(schemaId)
  assert.deepEqual(resolved.schema, schema)
})

test('missing objects resolve as notFound, v2 definitions as unsupported', async () => {
  const anoncreds = issuer.modules.anoncreds
  assert.equal((await anoncreds.getSchema(mintObjectId(did, 'v2', 'SCHEMA'))).resolutionMetadata.error, 'notFound')
  assert.equal((await anoncreds.getCredentialDefinition(mintObjectId(did, 'v1', 'PUBLIC_CRED_DEF'))).resolutionMetadata.error, 'notFound')
  for (const resolution of [
    await anoncreds.getCredentialDefinition(mintObjectId(did, 'v2', 'PUBLIC_CRED_DEF')),
    await anoncreds.getRevocationRegistryDefinition(mintObjectId(did, 'v2', 'REV_REG_DEF')),
    await anoncreds.getRevocationStatusList(mintObjectId(did, 'v2', 'REV_REG_DEF'), now()),
  ]) {
    assert.equal(resolution.resolutionMetadata.error, 'unsupportedAnonCredsMethod')
  }
})

test('the chaincode refuses a token signed with a key that is not in the DID document', async () => {
  const other = await createVdrAgent('live-forger', client, { dataDirectory: join(workDir, 'forger') })
  try {
    // The forger claims the issuer DID locally, but signs with a key of its own.
    const { keyId } = await other.kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })
    await other.dids.import({ did, keys: [{ didDocumentRelativeKeyId: '#key-1', kmsKeyId: keyId }] })
    const { schemaState } = await other.modules.anoncreds.registerSchema({
      schema: { issuerId: did, name: 'Forged', version: '1.0', attrNames: ['x'] },
      options: {},
    })
    assert.equal(schemaState.state, 'failed')
    assert.match(schemaState.reason, /createSchema: endorsement refused: .*invalid jwt signature/)
  } finally {
    await other.shutdown()
  }
})

test('a revocable credential definition made by anoncreds-rs passes the v1 checks and reads back', async () => {
  const { credentialDefinitionState } = await issuer.modules.anoncreds.registerCredentialDefinition({
    credentialDefinition: { issuerId: did, schemaId, tag: 'default' },
    options: { supportRevocation: true },
  })
  assert.equal(credentialDefinitionState.state, 'finished', JSON.stringify(credentialDefinitionState))
  credentialDefinitionId = credentialDefinitionState.credentialDefinitionId as string
  assert.equal(parseObjectId(credentialDefinitionId)?.version, 'v1')

  const resolved = await issuer.modules.anoncreds.getCredentialDefinition(credentialDefinitionId)
  assert.deepEqual(resolved.credentialDefinition, credentialDefinitionState.credentialDefinition)
})

async function newRegistry(tag: string): Promise<string> {
  const { revocationRegistryDefinitionState: state } = await issuer.modules.anoncreds.registerRevocationRegistryDefinition({
    revocationRegistryDefinition: { issuerId: did, tag, credentialDefinitionId, maximumCredentialNumber: 10 },
    options: {},
  })
  assert.equal(state.state, 'finished', JSON.stringify(state))
  const id = state.revocationRegistryDefinitionId as string
  const { revocationStatusListState } = await issuer.modules.anoncreds.registerRevocationStatusList({
    revocationStatusList: { issuerId: did, revocationRegistryDefinitionId: id },
    options: {},
  })
  assert.equal(revocationStatusListState.state, 'finished', JSON.stringify(revocationStatusListState))
  registries.push(id)
  return id
}

test('a revocation registry definition is written, and its tails file is served under the URL it names', async () => {
  const id = await newRegistry('first')
  const { revocationRegistryDefinition } = await issuer.modules.anoncreds.getRevocationRegistryDefinition(id)
  assert.ok(revocationRegistryDefinition)
  assert.equal(revocationRegistryDefinition.revocDefType, 'CL_ACCUM')
  assert.match(revocationRegistryDefinition.value.tailsLocation, /^http:\/\/localhost:\d+\/\w+$/)

  // A holder downloads it and checks it against the tailsHash on the ledger.
  const holderTails = new BasicTailsFileService({ tailsDirectoryPath: join(workDir, 'holder') })
  const { tailsFilePath } = await holderTails.getTailsFile(issuer.context, { revocationRegistryDefinition })
  assert.ok(tailsFilePath.startsWith(join(workDir, 'holder')) && existsSync(tailsFilePath))
})

test('a revocation goes out under the version guard, and each time resolves to the list then current', async () => {
  const id = registries[0]
  const before = await issuer.modules.anoncreds.getRevocationStatusList(id, now())
  assert.equal(before.revocationStatusListMetadata.version, 0)
  const createdAt = before.revocationStatusList?.timestamp as number

  await nextSecond()
  const { revocationStatusListState, registrationMetadata } = await issuer.modules.anoncreds.updateRevocationStatusList({
    revocationStatusList: { revocationRegistryDefinitionId: id, revokedCredentialIndexes: [3] },
    options: {},
  })
  assert.equal(revocationStatusListState.state, 'finished', JSON.stringify(revocationStatusListState))
  assert.equal(registrationMetadata.transaction, 'updateRevRegEntryIfGuardsUnchanged')
  const revokedAt = revocationStatusListState.revocationStatusList.timestamp
  assert.ok(revokedAt > createdAt)

  const atCreation = await issuer.modules.anoncreds.getRevocationStatusList(id, createdAt)
  const atRevocation = await issuer.modules.anoncreds.getRevocationStatusList(id, revokedAt)
  const tooEarly = await issuer.modules.anoncreds.getRevocationStatusList(id, createdAt - 1)
  assert.deepEqual([atCreation.revocationStatusListMetadata.version, atRevocation.revocationStatusListMetadata.version], [0, 1])
  assert.equal(atCreation.revocationStatusList?.revocationList.filter(Boolean).length, 0)
  assert.equal(atRevocation.revocationStatusList?.revocationList.filter(Boolean).length, 1)
  assert.notEqual(atCreation.revocationStatusList?.currentAccumulator, atRevocation.revocationStatusList?.currentAccumulator)
  assert.equal(tooEarly.resolutionMetadata.error, 'notFound')
})

test('a revocation guarded on another registry is refused once that registry has moved', async () => {
  const [first] = registries
  const second = await newRegistry('second')
  const seen = await issuer.modules.anoncreds.getRevocationStatusList(second, now())
  const expectedVersion = Number(seen.revocationStatusListMetadata.version)

  const moved = await issuer.modules.anoncreds.updateRevocationStatusList({
    revocationStatusList: { revocationRegistryDefinitionId: second, revokedCredentialIndexes: [1] },
    options: {},
  })
  assert.equal(moved.revocationStatusListState.state, 'finished')

  const guard = (version: number) => ({ guards: [{ revocationRegistryDefinitionId: second, expectedVersion: version }] })
  const stale = await issuer.modules.anoncreds.updateRevocationStatusList({
    revocationStatusList: { revocationRegistryDefinitionId: first, revokedCredentialIndexes: [4] },
    options: guard(expectedVersion),
  })
  assert.equal(stale.revocationStatusListState.state, 'failed')
  assert.match(
    stale.revocationStatusListState.state === 'failed' ? stale.revocationStatusListState.reason : '',
    /endorsement refused: .*guard registry .* is at version 1/
  )

  const fresh = await issuer.modules.anoncreds.updateRevocationStatusList({
    revocationStatusList: { revocationRegistryDefinitionId: first, revokedCredentialIndexes: [4] },
    options: guard(expectedVersion + 1),
  })
  assert.equal(fresh.revocationStatusListState.state, 'finished', JSON.stringify(fresh.revocationStatusListState))
})

test('two revocations raced over two registries: guarded, one commits; unguarded, both do', async () => {
  const sides = (index: number) =>
    registries.map((id) => ({ agent: issuer, revocationRegistryDefinitionId: id, revokedIndex: index })) as [
      { agent: VdrAgent; revocationRegistryDefinitionId: string; revokedIndex: number },
      { agent: VdrAgent; revocationRegistryDefinitionId: string; revokedIndex: number },
    ]

  const guarded = await raceRevocations(sides(6), true)
  assert.deepEqual(guarded.map((outcome) => outcome.validationCode).sort(), ['MVCC_READ_CONFLICT', 'VALID'], JSON.stringify(guarded))

  const unguarded = await raceRevocations(sides(7), false)
  assert.deepEqual(
    unguarded.map((outcome) => outcome.validationCode),
    ['VALID', 'VALID'],
    JSON.stringify(unguarded)
  )
  assert.ok(unguarded.every((outcome) => outcome.transaction === 'updateRevRegEntry'))
})
