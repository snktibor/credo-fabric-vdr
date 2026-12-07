import { cryptoConfigDir, peerPorts } from '../demo/network.js'
import { FabricVdrClient, FabricVdrError, fabloIdentity, parseObjectId } from '../src/index.js'

/** The tool reads through Org1's peer as an ordinary member (User1), never as an admin. */
export const readerContext = 'peer0.org1.example.com · User1@Org1MSP · my-channel1 / vdrchaincode'

export function connectReader(): Promise<FabricVdrClient> {
  return FabricVdrClient.connect(fabloIdentity(cryptoConfigDir, 1, peerPorts[1], 'User1'))
}

/** One element of a `list*` query: the key and the stored record. */
export interface Entry {
  id: string
  value: Record<string, any>
}

export interface Ledger {
  dids: Entry[]
  schemas: Entry[]
  credDefs: Entry[]
  revRegDefs: Entry[]
}

/** A revocation registry definition with its current entry, as one row of the registry list. */
export interface Registry {
  id: string
  issuerId: string
  profile: 'v1' | 'v2'
  type: string
  maxCredNum: number
  credDefId: string
  createdAt: string
  tailsLocation?: string
  /** The fields below are absent when no entry was ever written for the definition. */
  version?: number
  updatedAt?: string
  /** v1 only: the revoked indexes now, and the length of the list. */
  revoked?: number[]
  listLength?: number
  /** v2 only: the accumulator value now. */
  accumulator?: string
}

/** One revision of a registry's entry, from `getRevRegEntryHistory`, with the block that committed it. */
export interface Revision {
  version: number
  txId: string
  /** ISO time the writing client declared for the transaction. */
  timestamp: string
  block: number
  /** v1 only: the revoked indexes after this revision. */
  revoked?: number[]
  /** v2 only: the accumulator value. */
  accumulator?: string
  /** What this revision changed against the one before it. */
  change: string
}

/** Names for DIDs and objects, so a person reads "University" instead of a UUID. Never on the ledger. */
export type Labels = Record<string, string>

const newestFirst = (a: Entry, b: Entry) => String(b.value.createdAt).localeCompare(String(a.value.createdAt))

export async function readLedger(client: FabricVdrClient): Promise<Ledger> {
  const [dids, schemas, credDefs, revRegDefs] = await Promise.all(
    ['listDids', 'listSchemas', 'listCredDefs', 'listRevRegDefs'].map(
      async (query) => (JSON.parse(await client.evaluate(query, [])) as Entry[]).sort(newestFirst)
    )
  )
  return { dids, schemas, credDefs, revRegDefs }
}

/** The current entry of a registry, or undefined when none was created yet. */
export async function currentEntry(client: FabricVdrClient, revRegDefId: string): Promise<Record<string, any> | undefined> {
  try {
    return JSON.parse(await client.evaluate('getRevRegEntry', [revRegDefId]))
  } catch (error) {
    if (error instanceof FabricVdrError && error.code === 'NOT_FOUND') return undefined
    throw error
  }
}

/** A v2 definition keeps its fields at the top level, a v1 one (`CL_ACCUM`) under `value`. */
export function describeRegistry(entry: Entry, current?: Record<string, any>): Registry {
  const def = entry.value
  const v1 = parseObjectId(entry.id)?.version === 'v1'
  return {
    id: entry.id,
    issuerId: def.issuerId,
    profile: v1 ? 'v1' : 'v2',
    type: v1 ? def.revocDefType : def.type,
    maxCredNum: v1 ? def.value.maxCredNum : def.maxCredNum,
    credDefId: def.credDefId,
    createdAt: def.createdAt,
    tailsLocation: v1 ? def.value.tailsLocation : undefined,
    version: current?.version,
    updatedAt: current?.updatedAt,
    revoked: current?.revocationList && indexesWhere(current.revocationList, (bit) => bit === 1),
    listLength: current?.revocationList?.length,
    accumulator: current?.accumValue,
  }
}

export async function readRegistries(client: FabricVdrClient, entries: Entry[]): Promise<Registry[]> {
  return Promise.all(entries.map(async (entry) => describeRegistry(entry, await currentEntry(client, entry.id))))
}

export async function readRegistry(client: FabricVdrClient, revRegDefId: string): Promise<Registry> {
  const definition = JSON.parse(await client.evaluate('getRevRegDef', [revRegDefId]))
  return describeRegistry({ id: revRegDefId, value: definition }, await currentEntry(client, revRegDefId))
}

/** The revision history of a registry, oldest first, each with its block number. */
export async function readHistory(client: FabricVdrClient, revRegDefId: string): Promise<Revision[]> {
  // The chaincode never deletes an entry, so no revision is a tombstone.
  const history: Array<Record<string, any>> = JSON.parse(await client.evaluate('getRevRegEntryHistory', [revRegDefId]))
  const blocks = await Promise.all(history.map((revision) => client.blockOf(revision.txId)))
  return describeChanges(history.map((revision, i) => ({ ...revision, block: blocks[i] })))
}

/** Turns raw history elements (v1 or v2 shape) into revisions that say what each one changed. */
export function describeChanges(history: Array<Record<string, any>>): Revision[] {
  return history.map((revision, i) => {
    const previous = history[i - 1]
    const base = { version: revision.version, txId: revision.txId, timestamp: revision.timestamp, block: revision.block }
    if (Array.isArray(revision.revocationList)) {
      const list: number[] = revision.revocationList
      const revoked = indexesWhere(list, (bit) => bit === 1)
      if (!previous) return { ...base, revoked, change: revoked.length ? `created, ${indexList(revoked)} revoked` : 'created' }
      const newlyRevoked = indexesWhere(list, (bit, j) => bit === 1 && previous.revocationList[j] !== 1)
      const reinstated = indexesWhere(list, (bit, j) => bit !== 1 && previous.revocationList[j] === 1)
      const parts = [
        newlyRevoked.length ? `revoked ${indexList(newlyRevoked)}` : '',
        reinstated.length ? `reinstated ${indexList(reinstated)}` : '',
      ].filter(Boolean)
      return { ...base, revoked, change: parts.join(', ') || 'list unchanged' }
    }
    const accumulator: string = revision.accumValue
    if (!previous) return { ...base, accumulator, change: 'created' }
    return { ...base, accumulator, change: accumulator === previous.accumValue ? 'accumulator unchanged' : 'accumulator updated' }
  })
}

function indexesWhere(list: number[], test: (bit: number, index: number) => boolean): number[] {
  return list.flatMap((bit, index) => (test(bit, index) ? [index] : []))
}

export function indexList(indexes: number[]): string {
  return indexes.map((index) => `#${index}`).join(', ')
}

export async function readRegistryView(client: FabricVdrClient, revRegDefId: string) {
  const [registry, history] = await Promise.all([readRegistry(client, revRegDefId), readHistory(client, revRegDefId)])
  return { registry, history }
}

export async function readComparison(client: FabricVdrClient, revRegDefIds: string[]) {
  // Oldest registry first, whatever order the ids came in.
  const views = (await Promise.all(revRegDefIds.map((id) => readRegistryView(client, id)))).sort((a, b) =>
    a.registry.createdAt.localeCompare(b.registry.createdAt)
  )
  return { registries: views.map((view) => view.registry), rows: alignByBlock(views.map((view) => view.history)) }
}

/** What happened to one registry in one block. */
export type Cell =
  | { kind: 'absent' }
  | { kind: 'created' | 'updated'; revision: Revision }
  | { kind: 'unchanged'; version: number }

/** One block in which at least one of the compared registries got a revision. */
export interface BlockRow {
  block: number
  timestamp: string
  cells: Cell[]
  /** Registries that existed before this block, and how many of them it updated. */
  existing: number
  updated: number
}

/**
 * Lines up the histories of several registries block by block, so a reader sees which registries
 * moved together. Two updates in one block were endorsed against the same state: a race.
 */
export function alignByBlock(lanes: Revision[][]): BlockRow[] {
  const blocks = [...new Set(lanes.flat().map((revision) => revision.block))].sort((a, b) => a - b)
  return blocks.map((block) => {
    const cells: Cell[] = lanes.map((revisions) => {
      // A registry gets at most one revision per block: a second write to the same key in one block fails MVCC.
      const index = revisions.findIndex((revision) => revision.block === block)
      if (index === 0) return { kind: 'created', revision: revisions[0] }
      if (index > 0) return { kind: 'updated', revision: revisions[index] }
      const before = revisions.filter((revision) => revision.block < block).at(-1)
      return before ? { kind: 'unchanged', version: before.version } : { kind: 'absent' }
    })
    const written = lanes.flat().filter((revision) => revision.block === block)
    return {
      block,
      timestamp: written.map((revision) => revision.timestamp).sort()[0],
      cells,
      existing: cells.filter((cell) => cell.kind === 'updated' || cell.kind === 'unchanged').length,
      updated: cells.filter((cell) => cell.kind === 'updated').length,
    }
  })
}

/** A person's name for an identifier: its own label, else the label of its issuer. */
export function labelOf(labels: Labels, id: string): string | undefined {
  return labels[id] ?? labels[parseObjectId(id)?.issuerDid ?? '']
}

/** The label with the short id beside it, or the short id alone: for plain text. */
export function nameOf(labels: Labels, id: string): string {
  const label = labelOf(labels, id)
  return label ? `${label} (${shortId(id)})` : shortId(id)
}

/** `VB20` from `ANONCREDS_V2/VB20/1.0`; a v1 type such as `CL_ACCUM` stays as it is. */
export function typeShort(type: string): string {
  return type.split('/')[1] ?? type
}

/** `did:vdr:…799375d4` for a DID, `…2d55fd86` for an object (where it appears, its kind is plain from the context). */
export function shortId(id: string): string {
  if (parseObjectId(id)) return `…${id.slice(-8)}`
  return id.length > 24 ? `${id.slice(0, id.indexOf(':', 4) + 1)}…${id.slice(-8)}` : id
}

/** `2026-12-07 10:03:44.832` from an ISO time; the tool shows every time in UTC. */
export function utc(iso: string | undefined): string {
  if (!iso) return ''
  return new Date(iso).toISOString().replace('T', ' ').replace('Z', '')
}
