import { resolve } from 'node:path'

import { FabricVdrClient, fabloIdentity } from '../src/index.js'

/** crypto-config of the running Fablo network; the identities are read from it at run time. */
export const cryptoConfigDir =
  process.env.VDR_CRYPTO_CONFIG ?? resolve(import.meta.dirname, '../../fablo-3org/fablo-target/fabric-config/crypto-config')

/** Gateway ports of peer0 of Org1..Org3 in the three-organisation network. */
export const peerPorts: Record<number, number> = { 1: 7041, 2: 7061, 3: 7081 }

export function connectAs(org: 1 | 2 | 3): Promise<FabricVdrClient> {
  return FabricVdrClient.connect(fabloIdentity(cryptoConfigDir, org, peerPorts[org]))
}
