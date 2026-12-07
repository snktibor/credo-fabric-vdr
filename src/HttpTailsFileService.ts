import { createReadStream } from 'node:fs'
import { copyFile, mkdir } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { type AnonCredsRevocationRegistryDefinition, BasicTailsFileService } from '@credo-ts/anoncreds'
import type { AgentContext } from '@credo-ts/core'

// Tails files are published under their base58 hash; nothing else is served.
const TAILS_NAME = /^\/([1-9A-HJ-NP-Za-km-z]{1,64})$/

/**
 * The issuer side of tails files: publishes each new tails file on a small HTTP server, under the
 * URL that goes into the revocation registry definition. Holders fetch it with Credo's
 * {@link BasicTailsFileService}, which checks the download against the definition's `tailsHash`.
 *
 * shortcut: plain HTTP on one host, fine for a local network; a deployment puts the files behind TLS.
 */
export class HttpTailsFileService extends BasicTailsFileService {
  private server?: Server
  private baseUrl?: string

  constructor(
    private readonly options: {
      /** Where the agent keeps its own tails files. */
      tailsDirectoryPath: string
      /** Where published files are copied to and served from. */
      publishDirectory: string
      /** Host name holders reach the server by. */
      host?: string
      /** 0 picks a free port. */
      port?: number
    }
  ) {
    super({ tailsDirectoryPath: options.tailsDirectoryPath })
  }

  /** Starts serving; returns the base URL. */
  async listen(): Promise<string> {
    await mkdir(this.options.publishDirectory, { recursive: true })
    const server = createServer((request, response) => {
      const name = TAILS_NAME.exec(request.url ?? '')?.[1]
      if (request.method !== 'GET' || !name) return void response.writeHead(404).end()
      createReadStream(join(this.options.publishDirectory, name))
        .on('error', () => (response.headersSent ? response.destroy() : response.writeHead(404).end()))
        .on('open', () => response.writeHead(200, { 'content-type': 'application/octet-stream' }))
        .pipe(response)
    })
    await new Promise<void>((resolve) => server.listen(this.options.port ?? 0, '127.0.0.1', resolve))
    this.server = server
    this.baseUrl = `http://${this.options.host ?? 'localhost'}:${(server.address() as AddressInfo).port}`
    return this.baseUrl
  }

  async close(): Promise<void> {
    await new Promise((resolve) => (this.server ? this.server.close(resolve) : resolve(undefined)))
  }

  async uploadTailsFile(
    _agentContext: AgentContext,
    { revocationRegistryDefinition }: { revocationRegistryDefinition: AnonCredsRevocationRegistryDefinition }
  ): Promise<{ tailsFileUrl: string }> {
    if (!this.baseUrl) throw new Error('the tails server is not listening; call listen() first')
    const { tailsLocation, tailsHash } = revocationRegistryDefinition.value
    await copyFile(tailsLocation, join(this.options.publishDirectory, tailsHash))
    return { tailsFileUrl: `${this.baseUrl}/${tailsHash}` }
  }
}
