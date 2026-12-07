import { createPrivateKey } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import * as grpc from '@grpc/grpc-js'
import {
  connect,
  type Contract,
  EndorseError,
  GatewayError,
  type Gateway,
  hash,
  signers,
  StatusCode,
} from '@hyperledger/fabric-gateway'
import { common } from '@hyperledger/fabric-protos'

/** Where to reach the network and which Fabric identity to use. Nothing here is stored in the repository. */
export interface FabricVdrClientOptions {
  /** Peer gateway endpoint, e.g. `localhost:7041`. */
  peerEndpoint: string
  /** Host name in the peer's TLS certificate, e.g. `peer0.org1.example.com`. */
  peerHostAlias: string
  /** PEM file of the peer's TLS CA. */
  tlsCertPath: string
  mspId: string
  /** PEM file of the client certificate. */
  certPath: string
  /** PEM file, or a directory holding exactly the one private key of the identity (a Fabric keystore). */
  keyPath: string
  channel?: string
  chaincode?: string
}

/**
 * Client options for an identity of a Fablo network, read from its crypto-config tree at run time.
 *
 * @param cryptoConfigDir the `fablo-target/fabric-config/crypto-config` directory of the network
 * @param org organisation number (1 for Org1)
 * @param peerPort gateway port of `peer0` of that organisation
 */
export function fabloIdentity(
  cryptoConfigDir: string,
  org: number,
  peerPort: number,
  user = 'Admin'
): FabricVdrClientOptions {
  const domain = `org${org}.example.com`
  const orgDir = join(cryptoConfigDir, 'peerOrganizations', domain)
  const userName = `${user}@${domain}`
  return {
    peerEndpoint: `localhost:${peerPort}`,
    peerHostAlias: `peer0.${domain}`,
    tlsCertPath: join(orgDir, 'peers', `peer0.${domain}`, 'tls', 'ca.crt'),
    mspId: `Org${org}MSP`,
    certPath: join(orgDir, 'users', userName, 'msp', 'signcerts', `${userName}-cert.pem`),
    keyPath: join(orgDir, 'users', userName, 'msp', 'keystore'),
  }
}

/** Outcome of a submitted transaction, as the committing peer validated it. */
export interface SubmitResult {
  /** Response of the chaincode, a JSON string. Empty when the transaction was not committed as VALID. */
  result: string
  txId: string
  block: number
  /** Fabric validation code: `VALID`, `MVCC_READ_CONFLICT`, ... */
  validationCode: string
}

/** A chaincode call that endorsement refused, with the message the chaincode gave. */
export class FabricVdrError extends Error {
  constructor(
    message: string,
    /** `NOT_FOUND`, `UNAUTHORIZED`, ... when the message lets us tell, otherwise `UNKNOWN`. */
    readonly code: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'FabricVdrError'
  }
}

const validationNames = new Map<number, string>(Object.entries(StatusCode).map(([name, code]) => [code, name]))

/** Thin wrapper over the Fabric Gateway SDK for the `VdrContract` chaincode. */
export class FabricVdrClient {
  private constructor(
    private readonly grpcClient: grpc.Client,
    private readonly gateway: Gateway,
    private readonly contract: Contract,
    private readonly channel: string
  ) {}

  static async connect(options: FabricVdrClientOptions): Promise<FabricVdrClient> {
    const tlsRootCert = await readFile(options.tlsCertPath)
    const grpcClient = new grpc.Client(options.peerEndpoint, grpc.credentials.createSsl(tlsRootCert), {
      'grpc.ssl_target_name_override': options.peerHostAlias,
    })
    const gateway = connect({
      client: grpcClient,
      identity: { mspId: options.mspId, credentials: await readFile(options.certPath) },
      signer: signers.newPrivateKeySigner(createPrivateKey(await readPrivateKey(options.keyPath))),
      hash: hash.sha256,
      evaluateOptions: () => ({ deadline: Date.now() + 10_000 }),
      endorseOptions: () => ({ deadline: Date.now() + 30_000 }),
      submitOptions: () => ({ deadline: Date.now() + 10_000 }),
      commitStatusOptions: () => ({ deadline: Date.now() + 60_000 }),
    })
    const channel = options.channel ?? 'my-channel1'
    const contract = gateway.getNetwork(channel).getContract(options.chaincode ?? 'vdrchaincode', 'VdrContract')
    return new FabricVdrClient(grpcClient, gateway, contract, channel)
  }

  /** Runs a read on one peer. */
  async evaluate(name: string, args: string[]): Promise<string> {
    try {
      return new TextDecoder().decode(await this.contract.evaluateTransaction(name, ...args))
    } catch (error) {
      throw toVdrError(name, error)
    }
  }

  /**
   * Endorses, submits and waits for the commit. An endorsement refusal throws {@link FabricVdrError};
   * a transaction invalidated at commit (an MVCC conflict) returns with its validation code.
   *
   * @param beforeSubmit awaited between endorsement and submission, so a caller can line up
   *     several transactions that were endorsed against the same ledger state
   */
  async submit(name: string, args: string[], beforeSubmit?: () => Promise<void>): Promise<SubmitResult> {
    let transaction
    try {
      transaction = await this.contract.newProposal(name, { arguments: args }).endorse()
    } catch (error) {
      throw toVdrError(name, error)
    }
    await beforeSubmit?.()
    const status = await (await transaction.submit()).getStatus()
    return {
      result: status.successful ? new TextDecoder().decode(transaction.getResult()) : '',
      txId: status.transactionId,
      block: Number(status.blockNumber),
      validationCode: validationNames.get(status.code) ?? String(status.code),
    }
  }

  /** Number of the block that holds a transaction, asked of the channel's query system chaincode (qscc). */
  async blockOf(txId: string): Promise<number> {
    const bytes = await this.gateway.getNetwork(this.channel).getContract('qscc').evaluateTransaction('GetBlockByTxID', this.channel, txId)
    return common.Block.deserializeBinary(bytes).getHeader()!.getNumber()
  }

  close(): void {
    this.gateway.close()
    this.grpcClient.close()
  }
}

async function readPrivateKey(keyPath: string): Promise<Buffer> {
  if (keyPath.endsWith('.pem') || keyPath.endsWith('_sk')) return readFile(keyPath)
  const files = await readdir(keyPath)
  if (files.length !== 1) throw new Error(`expected exactly one private key in ${keyPath}, found ${files.length}`)
  return readFile(join(keyPath, files[0]))
}

const codesByMessage: Array<[RegExp, string]> = [
  [/was not found/, 'NOT_FOUND'],
  [/already exists/, 'ALREADY_EXISTS'],
  [/guard registry .* is at version/, 'FAILED_PRECONDITION'],
  [/jwt|unauthori[sz]ed|is not active/i, 'UNAUTHORIZED'],
  [/must |may contain only|has \d+ entries/, 'INVALID_ARGUMENT'],
]

function toVdrError(name: string, error: unknown): Error {
  if (!(error instanceof GatewayError)) return error instanceof Error ? error : new Error(String(error))
  // The chaincode's message travels in the details, one per endorsing peer.
  const message = error.details.map((detail) => detail.message).find(Boolean) ?? error.message
  const code = codesByMessage.find(([pattern]) => pattern.test(message))?.[1] ?? 'UNKNOWN'
  const kind = error instanceof EndorseError ? 'endorsement' : 'evaluation'
  return new FabricVdrError(`${name}: ${kind} refused: ${message}`, code, { cause: error })
}
