/**
 * Issuance, verification and revocation of an AnonCreds v1 credential between three Credo agents,
 * with the Fabric VDR as the registry; then two issuers racing to revoke, without and with the guard.
 *
 * Every narrative line goes to stdout; DEMO_RUN_DIR/report.json records every transaction.
 * Run it with `npm run demo` once the network of the README is up. The agents take the DIDComm ports
 * from DEMO_PORT_BASE (default 9101) upward.
 */
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { dateToTimestamp } from '@credo-ts/anoncreds'
import type { BaseEvent } from '@credo-ts/core'
import {
  DidCommCredentialEventTypes,
  type DidCommCredentialExchangeRecord,
  type DidCommCredentialStateChangedEvent,
  DidCommProofEventTypes,
  type DidCommProofExchangeRecord,
  type DidCommProofStateChangedEvent,
} from '@credo-ts/didcomm'

import { type FabricVdrClient, HttpTailsFileService } from '../src/index.js'
import { createVdrAgent, type VdrAgent } from './agent.js'
import { connectAs, peerPorts } from './network.js'
import { type RaceOutcome, raceRevocations } from './race.js'

interface Transaction {
  name: string
  txId: string
  block: number
  validationCode: string
}

interface Step {
  id: string
  title: string
  transactions: Transaction[]
}

const runDir = process.env.DEMO_RUN_DIR ?? (await mkdtemp(join(tmpdir(), 'credo-demo-')))
const portBase = Number(process.env.DEMO_PORT_BASE ?? 9101)
const credoVersion = createRequire(import.meta.url)('@credo-ts/core/package.json').version as string

const report = {
  outcome: 'failed' as 'passed' | 'failed',
  startedAt: new Date().toISOString(),
  versions: { node: process.version, credo: credoVersion },
  parties: [] as Array<{ role: string; name: string; msp: string; peer: string; did?: string }>,
  steps: [] as Step[],
  objects: {} as Record<string, string>,
  verifications: [] as Array<{ when: string; state: string; isVerified: boolean; holderSawRevoked: boolean; errorMessage?: string }>,
  revocation: {} as Record<string, unknown>,
  race: {} as Record<'unguarded' | 'guarded', unknown>,
  listedOnLedger: {} as Record<string, boolean>,
  error: undefined as string | undefined,
}

// ---- narrative --------------------------------------------------------------------------------

const say = (line = '') => process.stdout.write(`${line}\n`)
const detail = (line: string) => say(`    ${line}`)
// Object identifiers start with the issuer's DID, shown once already; the path names the object.
const short = (id: string) => `…${id.slice(id.indexOf('/anoncreds/'))}`
let current: Step

function step(id: string, title: string): void {
  current = { id, title, transactions: [] }
  report.steps.push(current)
  say()
  say(`━━━ ${report.steps.length}) ${title}`)
}

function committed(name: string, metadata: Record<string, unknown>, what: string): void {
  const tx = { name, txId: String(metadata.txId), block: Number(metadata.block), validationCode: 'VALID' }
  current.transactions.push(tx)
  say(`✓ ${what}`)
  detail(`${name} → VALID in block ${tx.block} (tx ${tx.txId.slice(0, 12)}…)`)
}

function expect(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// ---- DIDComm helpers --------------------------------------------------------------------------

function nextCredentialState(agent: VdrAgent, match: (record: DidCommCredentialExchangeRecord) => boolean) {
  return nextEvent<DidCommCredentialStateChangedEvent, DidCommCredentialExchangeRecord>(
    agent,
    DidCommCredentialEventTypes.DidCommCredentialStateChanged,
    (event) => event.payload.credentialExchangeRecord,
    match
  )
}

function nextProofState(agent: VdrAgent, match: (record: DidCommProofExchangeRecord) => boolean) {
  return nextEvent<DidCommProofStateChangedEvent, DidCommProofExchangeRecord>(
    agent,
    DidCommProofEventTypes.ProofStateChanged,
    (event) => event.payload.proofRecord,
    match
  )
}

function nextEvent<E extends BaseEvent, R>(
  agent: VdrAgent,
  type: E['type'],
  recordOf: (event: E) => R,
  match: (record: R) => boolean,
  timeoutMs = 60_000
): Promise<R> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      agent.events.off<E>(type, listener)
      reject(new Error(`no ${type} event within ${timeoutMs / 1000} s`))
    }, timeoutMs)
    const listener = (event: E) => {
      const record = recordOf(event)
      if (!match(record)) return
      clearTimeout(timer)
      agent.events.off<E>(type, listener)
      resolve(record)
    }
    agent.events.on<E>(type, listener)
  })
}

/** Out-of-band invitation from `inviter`, accepted by `invitee`; returns the inviter's connection id. */
async function connect(inviter: VdrAgent, invitee: VdrAgent, labels: [string, string]): Promise<string> {
  const outOfBand = await inviter.didcomm.oob.createInvitation({ label: labels[0] })
  const { connectionRecord } = await invitee.didcomm.oob.receiveInvitation(outOfBand.outOfBandInvitation, { label: labels[1] })
  expect(connectionRecord !== undefined, 'the invitation produced no connection')
  await invitee.didcomm.connections.returnWhenIsConnected(connectionRecord.id)
  const [inviterSide] = await inviter.didcomm.connections.findAllByOutOfBandId(outOfBand.id)
  return (await inviter.didcomm.connections.returnWhenIsConnected(inviterSide.id)).id
}

const now = () => dateToTimestamp(new Date())
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100 - (Date.now() % 1000)))

// ---- the run ----------------------------------------------------------------------------------

const clients: FabricVdrClient[] = []
const tailsServers: HttpTailsFileService[] = []
const agents: VdrAgent[] = []

async function party(role: string, name: string, org: 1 | 2 | 3, options: { issuer?: boolean; didcommPort?: number }) {
  const client = await connectAs(org)
  clients.push(client)
  const dataDirectory = join(runDir, 'agents', name.toLowerCase())
  let tailsFileService: HttpTailsFileService | undefined
  if (options.issuer) {
    tailsFileService = new HttpTailsFileService({
      tailsDirectoryPath: join(dataDirectory, 'tails'),
      publishDirectory: join(runDir, 'published-tails', name.toLowerCase()),
    })
    await tailsFileService.listen()
    tailsServers.push(tailsFileService)
  }
  const agent = await createVdrAgent(name, client, { dataDirectory, tailsFileService, didcommPort: options.didcommPort })
  agents.push(agent)
  const entry = { role, name, msp: `Org${org}MSP`, peer: `peer0.org${org}.example.com:${peerPorts[org]}` }
  report.parties.push(entry)
  return { agent, entry }
}

async function publishIssuer(agent: VdrAgent, entry: { name: string; did?: string }) {
  const { didState, didRegistrationMetadata } = await agent.dids.create({ method: 'vdr' })
  expect(didState.state === 'finished', `DID registration failed: ${JSON.stringify(didState)}`)
  entry.did = didState.did
  committed('createDid', didRegistrationMetadata, `${entry.name} published its DID: ${didState.did}`)
  detail('the DID document holds one P-256 key; every later write of this issuer is signed with it')
  return didState.did as string
}

async function publishRegistry(agent: VdrAgent, issuerId: string, credentialDefinitionId: string, tag: string) {
  const definition = await agent.modules.anoncreds.registerRevocationRegistryDefinition({
    revocationRegistryDefinition: { issuerId, tag, credentialDefinitionId, maximumCredentialNumber: 100 },
    options: {},
  })
  const state = definition.revocationRegistryDefinitionState
  expect(state.state === 'finished', `revocation registry failed: ${JSON.stringify(state)}`)
  const id = state.revocationRegistryDefinitionId
  committed('createRevRegDefV1', definition.registrationMetadata, `revocation registry for up to 100 credentials: ${short(id)}`)
  detail(`tails file served at ${state.revocationRegistryDefinition.value.tailsLocation}`)

  const list = await agent.modules.anoncreds.registerRevocationStatusList({
    revocationStatusList: { issuerId, revocationRegistryDefinitionId: id },
    options: {},
  })
  expect(list.revocationStatusListState.state === 'finished', `status list failed: ${JSON.stringify(list.revocationStatusListState)}`)
  committed('createRevRegEntry', list.registrationMetadata, 'first status list published: nothing revoked, version 0')
  return id
}

async function presentDegree(holder: VdrAgent, verifier: VdrAgent, connectionId: string, credentialDefinitionId: string, when: string) {
  const nonRevokedAt = now()
  const requestReceived = nextProofState(holder, (record) => record.state === 'request-received')
  const request = await verifier.didcomm.proofs.requestProof({
    connectionId,
    protocolVersion: 'v2',
    proofFormats: {
      anoncreds: {
        name: 'degree check',
        version: '1.0',
        requested_attributes: { degree: { name: 'degree', restrictions: [{ cred_def_id: credentialDefinitionId }] } },
        non_revoked: { to: nonRevokedAt },
      },
    },
  })
  say(`✓ Employer asks Alice to prove her degree, with a credential not revoked at ${new Date(nonRevokedAt * 1000).toISOString()}`)
  const received = await requestReceived
  const finished = nextProofState(verifier, (record) => record.id === request.id && ['done', 'abandoned'].includes(record.state))

  // The wallet normally leaves a revoked credential out; here it offers it anyway, so the
  // verifier, not the holder, has to catch the revocation.
  const anyway = { anoncreds: { filterByNonRevocationRequirements: false } }
  const candidates = await holder.didcomm.proofs.getCredentialsForRequest({ proofExchangeRecordId: received.id, proofFormats: anyway })
  const holderSawRevoked = candidates.proofFormats.anoncreds?.attributes.degree?.[0]?.revoked === true
  detail(`Alice's wallet reads the status list from the ledger: her credential is ${holderSawRevoked ? 'REVOKED' : 'not revoked'}`)
  const { proofFormats } = await holder.didcomm.proofs.selectCredentialsForRequest({
    proofExchangeRecordId: received.id,
    proofFormats: anyway,
  })
  await holder.didcomm.proofs.acceptRequest({ proofExchangeRecordId: received.id, proofFormats })
  detail(holderSawRevoked ? 'Alice presents it anyway' : 'Alice presents it')

  const result = await finished
  report.verifications.push({
    when,
    state: result.state,
    isVerified: result.isVerified === true,
    holderSawRevoked,
    errorMessage: result.errorMessage,
  })
  return result
}

async function main(): Promise<void> {
  await mkdir(runDir, { recursive: true })
  say(
    `Credo ${credoVersion} on Node ${process.version}; three Credo agents, each talking to the ledger through its own organisation's peer`
  )

  // ---------------------------------------------------------------------------------------------
  step('setup', 'The parties: an issuer, a holder and a verifier, each on its own organisation')
  const university = await party('issuer', 'University', 1, { issuer: true, didcommPort: portBase })
  const alice = await party('holder', 'Alice', 2, { didcommPort: portBase + 1 })
  const employer = await party('verifier', 'Employer', 3, { didcommPort: portBase + 2 })
  for (const { role, name, msp, peer } of report.parties) say(`✓ ${name} (${role}) — Credo agent, ${msp}, ${peer}`)

  // ---------------------------------------------------------------------------------------------
  step('publish', 'The University publishes its DID, a schema and a credential definition')
  const issuerId = await publishIssuer(university.agent, university.entry)
  const schema = await university.agent.modules.anoncreds.registerSchema({
    schema: { issuerId, name: 'Diploma', version: '1.0', attrNames: ['name', 'degree', 'year'] },
    options: {},
  })
  expect(schema.schemaState.state === 'finished', `schema failed: ${JSON.stringify(schema.schemaState)}`)
  const schemaId = schema.schemaState.schemaId
  committed('createSchema', schema.registrationMetadata, `schema "Diploma 1.0" (name, degree, year): ${short(schemaId)}`)

  const credentialDefinition = await university.agent.modules.anoncreds.registerCredentialDefinition({
    credentialDefinition: { issuerId, schemaId, tag: 'diploma' },
    options: { supportRevocation: true },
  })
  const cdState = credentialDefinition.credentialDefinitionState
  expect(cdState.state === 'finished', `credential definition failed: ${JSON.stringify(cdState)}`)
  const credentialDefinitionId = cdState.credentialDefinitionId
  committed(
    'createCredDefV1',
    credentialDefinition.registrationMetadata,
    `AnonCreds v1 credential definition (CL, revocable): ${short(credentialDefinitionId)}`
  )
  detail('the chaincode checked its shape: the CL public key and the revocation key, field by field')
  report.objects = { issuerDid: issuerId, schemaId, credentialDefinitionId }

  // ---------------------------------------------------------------------------------------------
  step('registry', 'The University opens a revocation registry')
  const revocationRegistryDefinitionId = await publishRegistry(university.agent, issuerId, credentialDefinitionId, 'diplomas-2026')
  report.objects.revocationRegistryDefinitionId = revocationRegistryDefinitionId

  // ---------------------------------------------------------------------------------------------
  step('issuance', 'Alice receives her diploma over DIDComm (issue-credential v2)')
  const universityToAlice = await connect(university.agent, alice.agent, ['University', 'Alice'])
  say('✓ Alice and the University are connected (out-of-band invitation, DID exchange)')
  const offerReceived = nextCredentialState(alice.agent, (record) => record.state === 'offer-received')
  await university.agent.didcomm.credentials.offerCredential({
    connectionId: universityToAlice,
    protocolVersion: 'v2',
    credentialFormats: {
      anoncreds: {
        credentialDefinitionId,
        revocationRegistryDefinitionId,
        revocationRegistryIndex: 1,
        attributes: [
          { name: 'name', value: 'Alice Example' },
          { name: 'degree', value: 'MSc Computer Engineering' },
          { name: 'year', value: '2026' },
        ],
      },
    },
  })
  const offer = await offerReceived
  say('✓ the University offers the diploma; Alice accepts')
  const stored = nextCredentialState(alice.agent, (record) => record.id === offer.id && record.state === 'done')
  await alice.agent.didcomm.credentials.acceptOffer({ credentialExchangeRecordId: offer.id })
  await stored
  const [credential] = await alice.agent.modules.anoncreds.getCredentials({ credentialDefinitionId })
  expect(credential !== undefined, 'the credential is not in the wallet')
  say(`✓ the diploma is in Alice's wallet, revocation index ${credential.credentialRevocationId}`)
  detail('Alice checked the issuer signature against the credential definition she read from the ledger')
  report.objects.credentialRevocationId = String(credential.credentialRevocationId)

  // ---------------------------------------------------------------------------------------------
  step('verification', 'Alice proves her degree to the Employer (present-proof v2)')
  const employerToAlice = await connect(employer.agent, alice.agent, ['Employer', 'Alice'])
  say('✓ Alice and the Employer are connected')
  const first = await presentDegree(alice.agent, employer.agent, employerToAlice, credentialDefinitionId, 'before-revocation')
  expect(first.isVerified === true && first.state === 'done', `the first presentation did not verify: ${first.errorMessage}`)
  say('✓ VERIFIED — the Employer read the definitions and the status list from the ledger and accepted the proof')

  // ---------------------------------------------------------------------------------------------
  step('revocation', 'The University revokes the diploma, under the version guard')
  await nextSecond() // the revocation gets a second of its own on the ledger's timeline
  const seen = await university.agent.modules.anoncreds.getRevocationStatusList(revocationRegistryDefinitionId, now())
  const expectedVersion = Number(seen.revocationStatusListMetadata.version)
  detail(`the University reads the current status list: version ${expectedVersion}`)
  const revoked = await university.agent.modules.anoncreds.updateRevocationStatusList({
    revocationStatusList: { revocationRegistryDefinitionId, revokedCredentialIndexes: [Number(credential.credentialRevocationId)] },
    options: {},
  })
  const rvState = revoked.revocationStatusListState
  expect(rvState.state === 'finished', `revocation failed: ${JSON.stringify(rvState)}`)
  const transaction = String(revoked.registrationMetadata.transaction)
  committed(transaction, revoked.registrationMetadata, `diploma #${credential.credentialRevocationId} revoked`)
  detail(
    `the write was accepted only because the list was still at version ${expectedVersion}; it is now version ${revoked.revocationStatusListMetadata.version}`
  )
  report.revocation = {
    transaction,
    expectedVersion,
    version: revoked.revocationStatusListMetadata.version,
    timestamp: rvState.revocationStatusList.timestamp,
    validationCode: 'VALID',
  }

  // ---------------------------------------------------------------------------------------------
  step('verification-after-revocation', 'Alice tries the same proof again')
  await nextSecond()
  const second = await presentDegree(alice.agent, employer.agent, employerToAlice, credentialDefinitionId, 'after-revocation')
  expect(second.isVerified === false, 'the presentation of a revoked credential was accepted')
  say('✓ REJECTED — the proof does not hold against the status list now on the ledger, in which the diploma is revoked')
  detail(`verifier: ${second.errorMessage ?? 'presentation not valid'}`)

  // ---------------------------------------------------------------------------------------------
  step('race-setup', 'Two issuers, two registries: the Institute joins on Org2')
  const institute = await party('issuer', 'Institute', 2, { issuer: true })
  const instituteDid = await publishIssuer(institute.agent, institute.entry)
  const instituteCredDef = await institute.agent.modules.anoncreds.registerCredentialDefinition({
    credentialDefinition: { issuerId: instituteDid, schemaId, tag: 'joint-diploma' },
    options: { supportRevocation: true },
  })
  const icdState = instituteCredDef.credentialDefinitionState
  expect(icdState.state === 'finished', `institute credential definition failed: ${JSON.stringify(icdState)}`)
  committed('createCredDefV1', instituteCredDef.registrationMetadata, 'the Institute defines its own credential on the same schema')
  const instituteRegistry = await publishRegistry(institute.agent, instituteDid, icdState.credentialDefinitionId, 'joint-2026')
  report.objects.instituteRegistryId = instituteRegistry
  say('  The rule both follow: a jointly awarded degree is withdrawn by ONE of them. Each checks')
  say('  that the other has not withdrawn, then withdraws in its own registry. Both act at once.')

  const sides = (index: number) =>
    [
      { agent: university.agent, revocationRegistryDefinitionId, revokedIndex: index },
      { agent: institute.agent, revocationRegistryDefinitionId: instituteRegistry, revokedIndex: index },
    ] as [Parameters<typeof raceRevocations>[0][0], Parameters<typeof raceRevocations>[0][1]]
  const names = ['University', 'Institute']
  const record = (key: 'unguarded' | 'guarded', outcomes: RaceOutcome[]) => {
    report.race[key] = {
      transaction: outcomes[0].transaction,
      submissions: outcomes.map((outcome, i) => ({ party: names[i], ...outcome })),
      committed: outcomes.filter((outcome) => outcome.validationCode === 'VALID').length,
    }
    for (const [i, outcome] of outcomes.entries()) {
      detail(
        `${names[i]} first looks at the ${names[1 - i]}'s registry: version ${outcome.otherVersionSeen}, the degree is not withdrawn there`
      )
    }
    for (const [i, outcome] of outcomes.entries()) {
      current.transactions.push({
        name: String(outcome.transaction),
        txId: String(outcome.txId),
        block: Number(outcome.block),
        validationCode: outcome.validationCode,
      })
      detail(`${names[i].padEnd(10)} ${outcome.transaction} → ${outcome.validationCode} (block ${outcome.block})`)
    }
  }

  // ---------------------------------------------------------------------------------------------
  step('race-unguarded', 'The race WITHOUT the guard')
  const unguarded = await raceRevocations(sides(2), false)
  record('unguarded', unguarded)
  const bothCommitted = unguarded.every((outcome) => outcome.validationCode === 'VALID')
  // The broken rule is the expected outcome here, so it is marked the way a failure would be.
  say(
    bothCommitted
      ? '✗ both withdrawals were committed: the degree was withdrawn twice and the rule is broken'
      : '✗ the unguarded race did not commit both writes'
  )
  detail('each write touched only its own registry, so the ledger had nothing to compare')

  // ---------------------------------------------------------------------------------------------
  step('race-guarded', 'The same race on another joint degree, WITH the guard')
  const guarded = await raceRevocations(sides(3), true)
  record('guarded', guarded)
  const oneCommitted = guarded.filter((outcome) => outcome.validationCode === 'VALID').length === 1
  say(`${oneCommitted ? '✓' : '✗'} exactly one withdrawal was committed; the other was invalidated at commit (MVCC_READ_CONFLICT)`)
  detail("each write also read the other registry's version, so the second one saw that the state it relied on had changed")

  // ---------------------------------------------------------------------------------------------
  step('summary', 'What the ledger shows')
  const listed = async (transaction: string, id: string) =>
    (JSON.parse(await clients[2].evaluate(transaction, [])) as Array<{ id: string }>).some((entry) => entry.id === id)
  report.listedOnLedger = {
    credentialDefinition: await listed('listCredDefs', credentialDefinitionId),
    revocationRegistryDefinition: await listed('listRevRegDefs', revocationRegistryDefinitionId),
  }
  say(
    `${report.listedOnLedger.credentialDefinition && report.listedOnLedger.revocationRegistryDefinition ? '✓' : '✗'} listCredDefs and listRevRegDefs, asked on Org3, include the v1 definitions`
  )
  expect(bothCommitted && oneCommitted, 'the race did not end as described')
  report.outcome = 'passed'
}

try {
  await main()
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error)
  say(`✗ ${report.error}`)
  process.exitCode = 1
} finally {
  await writeFile(join(runDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  for (const agent of agents) await agent.shutdown().catch(() => undefined)
  for (const server of tailsServers) await server.close()
  for (const client of clients) client.close()
}
