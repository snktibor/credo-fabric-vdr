export { transactionDigest, signDidJwt, VDR_AUDIENCE } from './didJwt.js'
export { FabricVdrAnonCredsRegistry, FabricVdrNotCommittedError, type FabricVdrStatusListOptions } from './FabricVdrAnonCredsRegistry.js'
export {
  FabricVdrClient,
  type FabricVdrClientOptions,
  FabricVdrError,
  fabloIdentity,
  type SubmitResult,
} from './FabricVdrClient.js'
export { type FabricVdrDidCreateOptions, FabricVdrDidRegistrar, FabricVdrDidResolver } from './FabricVdrDid.js'
export {
  type AnonCredsObjectType,
  mintObjectId,
  mintVdrDid,
  parseObjectId,
  uuidv7,
  VDR_DID_METHOD,
  vdrIdentifierRegex,
} from './identifiers.js'
export { HttpTailsFileService } from './HttpTailsFileService.js'
