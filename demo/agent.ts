import { AnonCredsModule } from '@credo-ts/anoncreds'
import { AskarModule } from '@credo-ts/askar'
import { Agent, DidsModule } from '@credo-ts/core'
import { agentDependencies } from '@credo-ts/node'
import { NativeAnoncreds } from '@hyperledger/anoncreds-nodejs'
import { NativeAskar, Store } from '@openwallet-foundation/askar-nodejs'

import {
  FabricVdrAnonCredsRegistry,
  type FabricVdrClient,
  FabricVdrDidRegistrar,
  FabricVdrDidResolver,
} from '../src/index.js'

/** The modules every agent of the demo and the tests needs to use the Fabric VDR. */
export function vdrModules(name: string, client: FabricVdrClient) {
  return {
    askar: new AskarModule({
      askar: NativeAskar,
      // An in-memory wallet with a throwaway key: the keys live only as long as the process.
      store: {
        id: name,
        key: Store.generateRawKey(),
        keyDerivationMethod: 'raw',
        database: { type: 'sqlite', config: { inMemory: true } },
      },
    }),
    anoncreds: new AnonCredsModule({
      anoncreds: NativeAnoncreds,
      registries: [new FabricVdrAnonCredsRegistry(client)],
    }),
    dids: new DidsModule({
      registrars: [new FabricVdrDidRegistrar(client)],
      resolvers: [new FabricVdrDidResolver(client)],
    }),
  } as const
}

export async function createVdrAgent(name: string, client: FabricVdrClient) {
  const agent = new Agent({ config: {}, dependencies: agentDependencies, modules: vdrModules(name, client) })
  await agent.initialize()
  return agent
}
