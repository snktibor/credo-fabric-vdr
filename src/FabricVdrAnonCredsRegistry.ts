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
 */
export class FabricVdrAnonCredsRegistry implements AnonCredsRegistry {
  readonly methodName = 'fabric-vdr'
  readonly supportedIdentifier = vdrIdentifierRegex
  // A status list must be read fresh at every timestamp, so nothing is cached.
  readonly allowsCaching = false
  readonly allowsLocalRecord = false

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
    return {
      credentialDefinitionId,
      resolutionMetadata: unsupportedOrPending(credentialDefinitionId),
      credentialDefinitionMetadata: {},
    }
  }

  async registerCredentialDefinition(
    _agentContext: AgentContext,
    { credentialDefinition }: RegisterCredentialDefinitionOptions
  ): Promise<RegisterCredentialDefinitionReturn> {
    return {
      credentialDefinitionState: { state: 'failed', reason: 'not implemented yet', credentialDefinition },
      credentialDefinitionMetadata: {},
      registrationMetadata: {},
    }
  }

  async getRevocationRegistryDefinition(
    _agentContext: AgentContext,
    revocationRegistryDefinitionId: string
  ): Promise<GetRevocationRegistryDefinitionReturn> {
    return {
      revocationRegistryDefinitionId,
      resolutionMetadata: unsupportedOrPending(revocationRegistryDefinitionId),
      revocationRegistryDefinitionMetadata: {},
    }
  }

  async registerRevocationRegistryDefinition(
    _agentContext: AgentContext,
    { revocationRegistryDefinition }: RegisterRevocationRegistryDefinitionOptions
  ): Promise<RegisterRevocationRegistryDefinitionReturn> {
    return {
      revocationRegistryDefinitionState: { state: 'failed', reason: 'not implemented yet', revocationRegistryDefinition },
      revocationRegistryDefinitionMetadata: {},
      registrationMetadata: {},
    }
  }

  async getRevocationStatusList(
    _agentContext: AgentContext,
    revocationRegistryId: string
  ): Promise<GetRevocationStatusListReturn> {
    return {
      resolutionMetadata: unsupportedOrPending(revocationRegistryId),
      revocationStatusListMetadata: {},
    }
  }

  async registerRevocationStatusList(
    _agentContext: AgentContext,
    { revocationStatusList }: RegisterRevocationStatusListOptions
  ): Promise<RegisterRevocationStatusListReturn> {
    return {
      revocationStatusListState: { state: 'failed', reason: 'not implemented yet', revocationStatusList },
      revocationStatusListMetadata: {},
      registrationMetadata: {},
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

function unsupportedOrPending(id: string): AnonCredsResolutionMetadata {
  if (parseObjectId(id)?.version === 'v2') {
    return {
      error: 'unsupportedAnonCredsMethod',
      message: `${id} is an AnonCreds v2 object; Credo speaks AnonCreds v1 only, so this registry serves v1 definitions`,
    }
  }
  return { error: 'notFound', message: 'not implemented yet' }
}

function resolutionError(error: unknown): AnonCredsResolutionMetadata {
  const notFound = error instanceof FabricVdrError && error.code === 'NOT_FOUND'
  return { error: notFound ? 'notFound' : 'invalid', message: reason(error) }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
