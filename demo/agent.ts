import { join } from 'node:path'

import { AnonCredsModule, BasicTailsFileService, type TailsFileService } from '@credo-ts/anoncreds'
import { AnonCredsDidCommCredentialFormatService, AnonCredsDidCommProofFormatService } from '@credo-ts/anoncreds/didcomm'
import { AskarModule } from '@credo-ts/askar'
import { Agent, DidsModule } from '@credo-ts/core'
import {
  DidCommAutoAcceptCredential,
  DidCommAutoAcceptProof,
  DidCommCredentialV2Protocol,
  DidCommHttpOutboundTransport,
  DidCommModule,
  DidCommProofV2Protocol,
} from '@credo-ts/didcomm'
import { agentDependencies, DidCommHttpInboundTransport } from '@credo-ts/node'
import { NativeAnoncreds } from '@hyperledger/anoncreds-nodejs'
import { NativeAskar, Store } from '@openwallet-foundation/askar-nodejs'

import {
  FabricVdrAnonCredsRegistry,
  type FabricVdrClient,
  FabricVdrDidRegistrar,
  FabricVdrDidResolver,
} from '../src/index.js'

export interface VdrAgentOptions {
  /** Directory for the agent's files (tails files); each agent gets its own. */
  dataDirectory: string
  /** Defaults to Credo's download-only service; an issuer passes an {@link HttpTailsFileService}. */
  tailsFileService?: TailsFileService
  /** Accept DIDComm messages over HTTP on this port. Without it the agent only sends. */
  didcommPort?: number
}

/** The modules every agent of the demo and the tests needs: wallet, AnonCreds on the VDR, DIDComm. */
export function vdrModules(name: string, client: FabricVdrClient, options: VdrAgentOptions) {
  const { didcommPort } = options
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
      tailsFileService:
        options.tailsFileService ?? new BasicTailsFileService({ tailsDirectoryPath: join(options.dataDirectory, 'tails') }),
    }),
    dids: new DidsModule({
      registrars: [new FabricVdrDidRegistrar(client)],
      resolvers: [new FabricVdrDidResolver(client)],
    }),
    didcomm: new DidCommModule({
      endpoints: didcommPort ? [`http://localhost:${didcommPort}`] : [],
      transports: {
        inbound: didcommPort ? [new DidCommHttpInboundTransport({ port: didcommPort })] : [],
        outbound: [new DidCommHttpOutboundTransport()],
      },
      connections: { autoAcceptConnections: true },
      credentials: {
        autoAcceptCredentials: DidCommAutoAcceptCredential.ContentApproved,
        credentialProtocols: [
          new DidCommCredentialV2Protocol({ credentialFormats: [new AnonCredsDidCommCredentialFormatService()] }),
        ],
      },
      proofs: {
        autoAcceptProofs: DidCommAutoAcceptProof.ContentApproved,
        proofProtocols: [new DidCommProofV2Protocol({ proofFormats: [new AnonCredsDidCommProofFormatService()] })],
      },
    }),
  } as const
}

export type VdrAgent = Agent<ReturnType<typeof vdrModules>>

export async function createVdrAgent(
  name: string,
  client: FabricVdrClient,
  options: VdrAgentOptions
): Promise<VdrAgent> {
  const agent = new Agent({ config: {}, dependencies: agentDependencies, modules: vdrModules(name, client, options) })
  await agent.initialize()
  return agent
}
