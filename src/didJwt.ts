import { createHash, randomUUID } from 'node:crypto'

import { type AgentContext, CredoError, DidRepository, Kms } from '@credo-ts/core'

/** The `aud` every token for the registry must carry. */
export const VDR_AUDIENCE = 'vdr-network:vdrchaincode'

/**
 * The `txd` claim: base64url(SHA-256(LP(method) || LP(arg1) || ... )), where LP is a 4-byte
 * big-endian length followed by the UTF-8 bytes. Must match JwtBinding.transactionDigest in the chaincode.
 */
export function transactionDigest(method: string, args: string[]): string {
  const sha = createHash('sha256')
  for (const part of [method, ...args]) {
    const bytes = Buffer.from(part, 'utf8')
    const length = Buffer.alloc(4)
    length.writeUInt32BE(bytes.length)
    sha.update(length).update(bytes)
  }
  return sha.digest('base64url')
}

/**
 * Signs the ES256 DID-JWT that authorizes one chaincode call, with the P-256 key the agent holds for
 * `did`. The token is bound to the deployment (`aud`), to this call (`txd`) and to one use (`jti`).
 */
export async function signDidJwt(
  agentContext: AgentContext,
  did: string,
  method: string,
  args: string[]
): Promise<string> {
  const didRecord = await agentContext.dependencyManager.resolve(DidRepository).findCreatedDid(agentContext, did)
  const key = didRecord?.keys?.[0]
  if (!key) throw new CredoError(`the agent holds no key for ${did}; create or import it first`)

  const now = Math.floor(Date.now() / 1000)
  // The chaincode checks the times against the client-declared transaction time, with 30 s of skew.
  const header = { alg: 'ES256', typ: 'JWT', kid: `${did}${key.didDocumentRelativeKeyId}` }
  const claims = {
    iss: did,
    sub: did,
    aud: [VDR_AUDIENCE],
    jti: randomUUID(),
    iat: now - 5,
    nbf: now - 5,
    exp: now + 120,
    txd: transactionDigest(method, args),
  }
  const signingInput = `${base64url(header)}.${base64url(claims)}`
  const kms = agentContext.dependencyManager.resolve(Kms.KeyManagementApi)
  const { signature } = await kms.sign({
    keyId: key.kmsKeyId,
    algorithm: 'ES256',
    data: Buffer.from(signingInput, 'utf8'),
  })
  return `${signingInput}.${Buffer.from(signature).toString('base64url')}`
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}
