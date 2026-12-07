import {
  type AgentContext,
  DidDocument,
  DidDocumentRole,
  type DidCreateOptions,
  type DidCreateResult,
  type DidDeactivateResult,
  DidRecord,
  type DidRegistrar,
  DidRepository,
  type DidResolutionResult,
  type DidResolver,
  type DidUpdateResult,
  JsonTransformer,
  Kms,
} from '@credo-ts/core'

import { type FabricVdrClient, FabricVdrError } from './FabricVdrClient.js'
import { mintVdrDid, VDR_DID_METHOD } from './identifiers.js'

const KEY_FRAGMENT = '#key-1'

/** The DID document as the chaincode stores it: only JsonWebKey2020 P-256 keys, no relationships. */
interface VdrDidDocument {
  id: string
  controller?: string
  verificationMethod: Array<Record<string, unknown> & { id: string }>
  service?: Array<Record<string, unknown>>
  status?: string
  createdAt?: string
  updatedAt?: string
}

export interface FabricVdrDidCreateOptions extends DidCreateOptions {
  method?: typeof VDR_DID_METHOD
  /** Defaults to a fresh `did:vdr:<UUIDv7>`. */
  did?: string
  options?: {
    /** A P-256 key the agent already holds; by default a new one is created. */
    keyId?: string
  }
}

/**
 * Writes a DID to the Fabric VDR with one P-256 key held by the agent, the key every later
 * DID-JWT of this issuer is signed with. Registration is open (`createDid` takes no token).
 */
export class FabricVdrDidRegistrar implements DidRegistrar {
  readonly supportedMethods = [VDR_DID_METHOD]

  constructor(private readonly client: FabricVdrClient) {}

  async create(agentContext: AgentContext, options: FabricVdrDidCreateOptions): Promise<DidCreateResult> {
    try {
      const kms = agentContext.dependencyManager.resolve(Kms.KeyManagementApi)
      const { keyId, publicJwk } = options.options?.keyId
        ? { keyId: options.options.keyId, publicJwk: await kms.getPublicKey({ keyId: options.options.keyId }) }
        : await kms.createKey({ type: { kty: 'EC', crv: 'P-256' } })
      if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256') {
        return failed(`the chaincode verifies ES256 only, so the key must be P-256, not ${publicJwk.kty}`)
      }

      const did = options.did ?? mintVdrDid()
      const document: VdrDidDocument = {
        id: did,
        controller: did,
        verificationMethod: [
          {
            id: `${did}${KEY_FRAGMENT}`,
            type: 'JsonWebKey2020',
            controller: did,
            publicKeyJwk: { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y },
          },
        ],
      }
      const outcome = await this.client.submit('createDid', [did, JSON.stringify(document)])
      if (outcome.validationCode !== 'VALID') {
        return failed(`createDid ${outcome.txId} was not committed: ${outcome.validationCode}`)
      }

      const didDocument = toCredoDidDocument(document)
      await agentContext.dependencyManager.resolve(DidRepository).save(
        agentContext,
        new DidRecord({
          did,
          role: DidDocumentRole.Created,
          didDocument,
          keys: [{ didDocumentRelativeKeyId: KEY_FRAGMENT, kmsKeyId: keyId }],
        })
      )
      return {
        didDocumentMetadata: {},
        didRegistrationMetadata: { txId: outcome.txId, block: outcome.block },
        didState: { state: 'finished', did, didDocument },
      }
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error))
    }
  }

  async update(): Promise<DidUpdateResult> {
    return failed('notSupported: updating a did:vdr DID is not implemented')
  }

  async deactivate(): Promise<DidDeactivateResult> {
    return failed('notSupported: deactivating a did:vdr DID is not implemented')
  }
}

/** Resolves `did:vdr` DIDs from the ledger. */
export class FabricVdrDidResolver implements DidResolver {
  readonly supportedMethods = [VDR_DID_METHOD]
  readonly allowsCaching = true

  constructor(private readonly client: FabricVdrClient) {}

  async resolve(_agentContext: AgentContext, did: string): Promise<DidResolutionResult> {
    try {
      const stored = JSON.parse(await this.client.evaluate('getDid', [did])) as VdrDidDocument
      return {
        didDocument: toCredoDidDocument(stored),
        didDocumentMetadata: {
          created: stored.createdAt,
          updated: stored.updatedAt,
          deactivated: stored.status === 'INACTIVE',
        },
        didResolutionMetadata: { contentType: 'application/did+ld+json' },
      }
    } catch (error) {
      const notFound = error instanceof FabricVdrError && error.code === 'NOT_FOUND'
      return {
        didDocument: null,
        didDocumentMetadata: {},
        didResolutionMetadata: {
          error: notFound ? 'notFound' : 'unknownError',
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }
}

/** The ledger keeps no verification relationships; every key of a VDR DID authenticates and asserts. */
function toCredoDidDocument(document: VdrDidDocument): DidDocument {
  const keyIds = document.verificationMethod.map((method) => method.id)
  return JsonTransformer.fromJSON(
    {
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
      id: document.id,
      controller: document.controller,
      verificationMethod: document.verificationMethod,
      authentication: keyIds,
      assertionMethod: keyIds,
      service: document.service,
    },
    DidDocument
  )
}

function failed(reason: string) {
  return {
    didDocumentMetadata: {},
    didRegistrationMetadata: {},
    didState: { state: 'failed' as const, reason },
  }
}
