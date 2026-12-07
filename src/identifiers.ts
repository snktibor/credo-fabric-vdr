import { randomBytes } from 'node:crypto'

/** DID method of the deployment. The chaincode accepts any DID; `did:vdr` is the reference deployment's convention. */
export const VDR_DID_METHOD = 'vdr'

export type AnonCredsObjectType = 'SCHEMA' | 'PUBLIC_CRED_DEF' | 'REV_REG_DEF'

const UUID_V7 = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-7[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
const VDR_DID = `did:${VDR_DID_METHOD}:[A-Za-z0-9._%-]+(?::[A-Za-z0-9._%-]+)*`

/** An issuer DID on the VDR, or an object identifier `<issuer DID>/anoncreds/<v1|v2>/<type>/<UUIDv7>`. */
export const vdrIdentifierRegex = new RegExp(
  `^${VDR_DID}(?:/anoncreds/v[12]/(?:SCHEMA|PUBLIC_CRED_DEF|REV_REG_DEF)/${UUID_V7})?$`
)

const objectIdRegex = new RegExp(
  `^(${VDR_DID})/anoncreds/(v[12])/(SCHEMA|PUBLIC_CRED_DEF|REV_REG_DEF)/${UUID_V7}$`
)

export interface ParsedObjectId {
  issuerDid: string
  version: 'v1' | 'v2'
  type: AnonCredsObjectType
}

export function parseObjectId(id: string): ParsedObjectId | undefined {
  const match = objectIdRegex.exec(id)
  if (!match) return undefined
  return { issuerDid: match[1], version: match[2] as 'v1' | 'v2', type: match[3] as AnonCredsObjectType }
}

/** Mints a fresh object identifier. Identifiers are client-minted; the chaincode only checks the grammar. */
export function mintObjectId(issuerDid: string, version: 'v1' | 'v2', type: AnonCredsObjectType): string {
  return `${issuerDid}/anoncreds/${version}/${type}/${uuidv7()}`
}

export function mintVdrDid(): string {
  return `did:${VDR_DID_METHOD}:${uuidv7()}`
}

/** RFC 9562 UUID version 7: 48-bit Unix milliseconds, then random bits. */
export function uuidv7(): string {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
