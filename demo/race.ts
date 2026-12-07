import { dateToTimestamp } from '@credo-ts/anoncreds'

import type { FabricVdrStatusListOptions } from '../src/index.js'
import type { VdrAgent } from './agent.js'

/** One side of a race: an issuer revoking one credential in its own registry. */
export interface RaceSide {
  agent: VdrAgent
  revocationRegistryDefinitionId: string
  revokedIndex: number
}

export interface RaceOutcome {
  revocationRegistryDefinitionId: string
  /** Version of the other side's registry this side read before writing. */
  otherVersionSeen: number
  state: 'finished' | 'failed'
  transaction?: string
  txId?: string
  block?: number
  /** `VALID` when committed; `MVCC_READ_CONFLICT` when the peers invalidated it at commit. */
  validationCode: string
  reason?: string
}

/**
 * Two revocations endorsed against the same ledger state and only then submitted, so they are
 * ordered into the chain together. Each side first reads the other issuer's registry, as when one
 * revocation decision depends on the other registry. Guarded, each write also requires that
 * registry to be still at the version read; the peers then commit one and invalidate the other.
 * Unguarded, the writes touch different keys and both commit.
 */
export async function raceRevocations(sides: [RaceSide, RaceSide], guarded: boolean): Promise<RaceOutcome[]> {
  // Both sides look at the other registry first; only the guarded write carries what they saw.
  const otherVersions = await Promise.all(
    sides.map(async (side, i) => {
      const { revocationStatusListMetadata } = await side.agent.modules.anoncreds.getRevocationStatusList(
        sides[1 - i].revocationRegistryDefinitionId,
        dateToTimestamp(new Date())
      )
      return Number(revocationStatusListMetadata.version)
    })
  )
  const options = sides.map((_, i): FabricVdrStatusListOptions =>
    guarded
      ? { guards: [{ revocationRegistryDefinitionId: sides[1 - i].revocationRegistryDefinitionId, expectedVersion: otherVersions[i] }] }
      : { unguarded: true }
  )
  const bothEndorsed = barrier(sides.length)
  return Promise.all(
    sides.map(async (side, i) => {
      const { revocationStatusListState, registrationMetadata } = await side.agent.modules.anoncreds.updateRevocationStatusList({
        revocationStatusList: {
          revocationRegistryDefinitionId: side.revocationRegistryDefinitionId,
          revokedCredentialIndexes: [side.revokedIndex],
        },
        options: { ...options[i], beforeSubmit: bothEndorsed } satisfies FabricVdrStatusListOptions,
      })
      const finished = revocationStatusListState.state === 'finished'
      return {
        revocationRegistryDefinitionId: side.revocationRegistryDefinitionId,
        otherVersionSeen: otherVersions[i],
        state: finished ? 'finished' : 'failed',
        transaction: registrationMetadata.transaction as string | undefined,
        txId: registrationMetadata.txId as string | undefined,
        block: registrationMetadata.block as number | undefined,
        validationCode: finished ? 'VALID' : String(registrationMetadata.validationCode ?? 'REFUSED'),
        reason: revocationStatusListState.state === 'failed' ? revocationStatusListState.reason : undefined,
      } satisfies RaceOutcome
    })
  )
}

/** Resolves for everyone once `parties` callers are waiting; a party that never arrives frees the rest after a while. */
export function barrier(parties: number, timeoutMs = 30_000): () => Promise<void> {
  let arrived = 0
  let release!: () => void
  const open = new Promise<void>((resolve) => {
    release = resolve
  })
  setTimeout(() => release(), timeoutMs).unref()
  return () => {
    if (++arrived === parties) release()
    return open
  }
}
