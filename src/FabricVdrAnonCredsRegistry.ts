import type {
  AnonCredsRegistry,
  AnonCredsResolutionMetadata,
  GetCredentialDefinitionReturn,
  GetRevocationRegistryDefinitionReturn,
  GetRevocationStatusListReturn,
  GetSchemaReturn,
  RegisterCredentialDefinitionOptions,
  RegisterCredentialDefinitionReturn,
  RegisterRevocationRegistryDefinitionOptions,
  RegisterRevocationRegistryDefinitionReturn,
  RegisterRevocationStatusListOptions,
  RegisterRevocationStatusListReturn,
  RegisterSchemaOptions,
  RegisterSchemaReturn,
} from '@credo-ts/anoncreds'
import type { AgentContext } from '@credo-ts/core'

import { signDidJwt } from './didJwt.js'
import { type FabricVdrClient, FabricVdrError, type SubmitResult } from './FabricVdrClient.js'
import { mintObjectId, parseObjectId, vdrIdentifierRegex } from './identifiers.js'

/** Options of a status list write, passed as `options` to Credo's `updateRevocationStatusList`. */
export interface FabricVdrStatusListOptions {
  /**
   * Further registries, v1 or v2, that must still be at the given version for the write to pass:
   * a revocation decided on the state of another registry is refused once that registry moves.
   */
  guards?: Array<{ revocationRegistryDefinitionId: string; expectedVersion: number }>
  /** Overwrite the current list whatever its version (`updateRevRegEntry`). */
  unguarded?: boolean
  /** Awaited between endorsement and submission; lines up concurrent writers in tests and demos. */
  beforeSubmit?: () => Promise<void>
}

/** One element of `getRevRegEntryHistory` for a v1 registry. */
interface StatusListRevision {
  txId: string
  timestamp: string
  deleted: boolean
  revocationList: number[]
  currentAccumulator: string
  version: number
}

/** Raised when a submitted transaction was ordered but not committed as VALID. */
export class FabricVdrNotCommittedError extends Error {
  constructor(readonly outcome: SubmitResult) {
    super(`transaction ${outcome.txId} was not committed: ${outcome.validationCode} (block ${outcome.block})`)
    this.name = 'FabricVdrNotCommittedError'
  }
}

/**
 * AnonCreds registry for Credo on the Hyperledger Fabric VDR.
 *
 * Credo creates AnonCreds v1 objects (CL signatures, CL_ACCUM revocation), so this registry writes
 * through the chaincode's v1 profile. Schemas have one shape for both profiles and keep their v2
 * path. v2 credential and revocation registry definitions are refused: no Credo agent can use them.
 *
 * Status lists live in the chaincode's revocation entry, whose history lets a holder and a verifier
 * agree on the list that was current at a given time.
 */
export class FabricVdrAnonCredsRegistry implements AnonCredsRegistry {
  readonly methodName = 'fabric-vdr'
  readonly supportedIdentifier = vdrIdentifierRegex
  // A status list must be read fresh at every timestamp, so nothing is cached.
  readonly allowsCaching = false
  readonly allowsLocalRecord = false

  /** Version of the newest status list this registry has read or written, per registry. */
  private readonly observedVersions = new Map<string, number>()

  constructor(private readonly client: FabricVdrClient) {}

  async getSchema(_agentContext: AgentContext, schemaId: string): Promise<GetSchemaReturn> {
    try {
      const record = JSON.parse(await this.client.evaluate('getSchema', [schemaId]))
      return {
        schemaId,
        schema: {
          issuerId: record.issuerId,
          name: record.name,
          version: record.version,
          attrNames: record.attrNames,
        },
        resolutionMetadata: {},
        schemaMetadata: { createdAt: record.createdAt },
      }
    } catch (error) {
      return { schemaId, resolutionMetadata: resolutionError(error), schemaMetadata: {} }
    }
  }

  async registerSchema(agentContext: AgentContext, { schema }: RegisterSchemaOptions): Promise<RegisterSchemaReturn> {
    const schemaId = mintObjectId(schema.issuerId, 'v2', 'SCHEMA')
    try {
      const outcome = await this.write(agentContext, schema.issuerId, 'createSchema', [
        schemaId,
        schema.name,
        schema.version,
        JSON.stringify(schema.attrNames),
      ])
      return {
        schemaState: { state: 'finished', schema, schemaId },
        schemaMetadata: {},
        registrationMetadata: { txId: outcome.txId, block: outcome.block },
      }
    } catch (error) {
      return {
        schemaState: { state: 'failed', reason: reason(error), schema, schemaId },
        schemaMetadata: {},
        registrationMetadata: {},
      }
    }
  }

  async getCredentialDefinition(
    _agentContext: AgentContext,
    credentialDefinitionId: string
  ): Promise<GetCredentialDefinitionReturn> {
    const refused = refuseV2(credentialDefinitionId)
    if (refused) return { credentialDefinitionId, resolutionMetadata: refused, credentialDefinitionMetadata: {} }
    try {
      const record = JSON.parse(await this.client.evaluate('getCredDef', [credentialDefinitionId]))
      const { issuerId, schemaId, type, tag, value } = record
      return {
        credentialDefinitionId,
        credentialDefinition: { issuerId, schemaId, type, tag, value },
        resolutionMetadata: {},
        credentialDefinitionMetadata: { createdAt: record.createdAt },
      }
    } catch (error) {
      return { credentialDefinitionId, resolutionMetadata: resolutionError(error), credentialDefinitionMetadata: {} }
    }
  }

  async registerCredentialDefinition(
    agentContext: AgentContext,
    { credentialDefinition }: RegisterCredentialDefinitionOptions
  ): Promise<RegisterCredentialDefinitionReturn> {
    const credentialDefinitionId = mintObjectId(credentialDefinition.issuerId, 'v1', 'PUBLIC_CRED_DEF')
    try {
      const outcome = await this.write(agentContext, credentialDefinition.issuerId, 'createCredDefV1', [
        credentialDefinitionId,
        JSON.stringify(credentialDefinition),
      ])
      return {
        credentialDefinitionState: { state: 'finished', credentialDefinition, credentialDefinitionId },
        credentialDefinitionMetadata: {},
        registrationMetadata: { txId: outcome.txId, block: outcome.block },
      }
    } catch (error) {
      return {
        credentialDefinitionState: { state: 'failed', reason: reason(error), credentialDefinition },
        credentialDefinitionMetadata: {},
        registrationMetadata: {},
      }
    }
  }

  async getRevocationRegistryDefinition(
    _agentContext: AgentContext,
    revocationRegistryDefinitionId: string
  ): Promise<GetRevocationRegistryDefinitionReturn> {
    const refused = refuseV2(revocationRegistryDefinitionId)
    if (refused) {
      return { revocationRegistryDefinitionId, resolutionMetadata: refused, revocationRegistryDefinitionMetadata: {} }
    }
    try {
      const record = JSON.parse(await this.client.evaluate('getRevRegDef', [revocationRegistryDefinitionId]))
      const { issuerId, revocDefType, credDefId, tag, value } = record
      return {
        revocationRegistryDefinitionId,
        revocationRegistryDefinition: { issuerId, revocDefType, credDefId, tag, value },
        resolutionMetadata: {},
        revocationRegistryDefinitionMetadata: { createdAt: record.createdAt },
      }
    } catch (error) {
      return {
        revocationRegistryDefinitionId,
        resolutionMetadata: resolutionError(error),
        revocationRegistryDefinitionMetadata: {},
      }
    }
  }

  async registerRevocationRegistryDefinition(
    agentContext: AgentContext,
    { revocationRegistryDefinition }: RegisterRevocationRegistryDefinitionOptions
  ): Promise<RegisterRevocationRegistryDefinitionReturn> {
    const { issuerId } = revocationRegistryDefinition
    const revocationRegistryDefinitionId = mintObjectId(issuerId, 'v1', 'REV_REG_DEF')
    try {
      const outcome = await this.write(agentContext, issuerId, 'createRevRegDefV1', [
        revocationRegistryDefinitionId,
        JSON.stringify(revocationRegistryDefinition),
      ])
      return {
        revocationRegistryDefinitionState: {
          state: 'finished',
          revocationRegistryDefinition,
          revocationRegistryDefinitionId,
        },
        revocationRegistryDefinitionMetadata: {},
        registrationMetadata: { txId: outcome.txId, block: outcome.block },
      }
    } catch (error) {
      return {
        revocationRegistryDefinitionState: { state: 'failed', reason: reason(error), revocationRegistryDefinition },
        revocationRegistryDefinitionMetadata: {},
        registrationMetadata: {},
      }
    }
  }

  /**
   * The status list that was current at `timestamp`: the last revision written at or before it. The
   * metadata carries that revision's `version`, the number a guard on this registry expects.
   */
  async getRevocationStatusList(
    _agentContext: AgentContext,
    revocationRegistryId: string,
    timestamp: number
  ): Promise<GetRevocationStatusListReturn> {
    const refused = refuseV2(revocationRegistryId)
    if (refused) return { resolutionMetadata: refused, revocationStatusListMetadata: {} }
    try {
      const history = (
        JSON.parse(await this.client.evaluate('getRevRegEntryHistory', [revocationRegistryId])) as StatusListRevision[]
      ).filter((revision) => !revision.deleted)
      const match = history.findLast((revision) => unixSeconds(revision.timestamp) <= timestamp)
      if (!match) {
        return {
          resolutionMetadata: {
            error: 'notFound',
            message: history.length
              ? `${revocationRegistryId} has no status list as early as ${timestamp}`
              : `${revocationRegistryId} has no status list yet`,
          },
          revocationStatusListMetadata: {},
        }
      }
      if (match === history.at(-1)) this.observedVersions.set(revocationRegistryId, match.version)
      return {
        revocationStatusList: {
          issuerId: parseObjectId(revocationRegistryId)?.issuerDid as string,
          revRegDefId: revocationRegistryId,
          revocationList: match.revocationList,
          currentAccumulator: match.currentAccumulator,
          timestamp: unixSeconds(match.timestamp),
        },
        resolutionMetadata: {},
        revocationStatusListMetadata: { version: match.version, txId: match.txId },
      }
    } catch (error) {
      return { resolutionMetadata: resolutionError(error), revocationStatusListMetadata: {} }
    }
  }

  /**
   * Publishes a status list. The first list of a registry is created; a later one replaces the
   * current list only while that list is still at the version this registry last read, so an
   * update computed from a stale list is refused instead of overwriting another writer's revocations.
   * See {@link FabricVdrStatusListOptions} for extra guards and for the unguarded write.
   */
  async registerRevocationStatusList(
    agentContext: AgentContext,
    { revocationStatusList, options }: RegisterRevocationStatusListOptions
  ): Promise<RegisterRevocationStatusListReturn> {
    const { issuerId, revRegDefId, revocationList, currentAccumulator } = revocationStatusList
    const { guards = [], unguarded = false, beforeSubmit } = options as FabricVdrStatusListOptions
    // The registry stamps the time itself, so the list goes out without one.
    const body = JSON.stringify({ issuerId, revRegDefId, revocationList, currentAccumulator })
    const observed = this.observedVersions.get(revRegDefId)
    const [method, args]: [string, string[]] =
      observed === undefined
        ? ['createRevRegEntry', [revRegDefId, body]]
        : unguarded
          ? ['updateRevRegEntry', [revRegDefId, body]]
          : [
              'updateRevRegEntryIfGuardsUnchanged',
              [
                revRegDefId,
                body,
                JSON.stringify([
                  { revRegDefId, expectedVersion: observed },
                  ...guards.map((guard) => ({
                    revRegDefId: guard.revocationRegistryDefinitionId,
                    expectedVersion: guard.expectedVersion,
                  })),
                ]),
              ],
            ]
    try {
      const outcome = await this.write(agentContext, issuerId, method, args, beforeSubmit)
      const parsed = JSON.parse(outcome.result)
      const record = method === 'updateRevRegEntryIfGuardsUnchanged' ? parsed.entry : parsed
      this.observedVersions.set(revRegDefId, record.version)
      return {
        revocationStatusListState: {
          state: 'finished',
          revocationStatusList: { issuerId, revRegDefId, revocationList, currentAccumulator, timestamp: record.timestamp },
        },
        revocationStatusListMetadata: { version: record.version },
        registrationMetadata: { txId: outcome.txId, block: outcome.block, transaction: method },
      }
    } catch (error) {
      const outcome = error instanceof FabricVdrNotCommittedError ? error.outcome : undefined
      return {
        revocationStatusListState: { state: 'failed', reason: reason(error), revocationStatusList },
        revocationStatusListMetadata: {},
        registrationMetadata: outcome
          ? { txId: outcome.txId, block: outcome.block, validationCode: outcome.validationCode, transaction: method }
          : { transaction: method },
      }
    }
  }

  /** Signs a DID-JWT for the call as `did` and submits it; anything but a VALID commit throws. */
  private async write(
    agentContext: AgentContext,
    did: string,
    method: string,
    args: string[],
    beforeSubmit?: () => Promise<void>
  ): Promise<SubmitResult> {
    const jwt = await signDidJwt(agentContext, did, method, args)
    const outcome = await this.client.submit(method, [...args, jwt], beforeSubmit)
    if (outcome.validationCode !== 'VALID') throw new FabricVdrNotCommittedError(outcome)
    return outcome
  }
}

function refuseV2(id: string): AnonCredsResolutionMetadata | undefined {
  if (parseObjectId(id)?.version !== 'v2') return undefined
  return {
    error: 'unsupportedAnonCredsMethod',
    message: `${id} is an AnonCreds v2 object; Credo speaks AnonCreds v1 only, so this registry serves v1 definitions`,
  }
}

function unixSeconds(isoTime: string): number {
  return Math.floor(Date.parse(isoTime) / 1000)
}

function resolutionError(error: unknown): AnonCredsResolutionMetadata {
  const notFound = error instanceof FabricVdrError && error.code === 'NOT_FOUND'
  return { error: notFound ? 'notFound' : 'invalid', message: reason(error) }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
