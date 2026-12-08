import type { BlockRow, Cell, Labels, Ledger, Registry, Revision } from './ledger.js'
import { indexList, nameOf, shortId, typeShort, utc } from './ledger.js'

export const kinds = ['registries', 'creddefs', 'schemas', 'dids'] as const
export type Kind = (typeof kinds)[number]

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
  return rows
    .map((row) =>
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join('  ')
        .trimEnd()
    )
    .join('\n')
}

const profileCounts = (ids: string[]) => {
  const v1 = ids.filter((id) => id.includes('/anoncreds/v1/')).length
  return `v1: ${v1}, v2: ${ids.length - v1}`
}

export function countsText(ledger: Ledger): string {
  return [
    `${ledger.dids.length} DIDs`,
    `${ledger.schemas.length} schemas`,
    `${ledger.credDefs.length} credential definitions (${profileCounts(ledger.credDefs.map((e) => e.id))})`,
    `${ledger.revRegDefs.length} revocation registries (${profileCounts(ledger.revRegDefs.map((e) => e.id))})`,
  ].join('\n')
}

export function listText(ledger: Ledger, kind: Kind, registries: Registry[], labels: Labels): string {
  switch (kind) {
    case 'registries':
      return table([
        ['registry', 'profile', 'version', 'last write (UTC)'],
        ...registries.map((r) => [
          nameOf(labels, r.id),
          `${r.profile} ${typeShort(r.type)}`,
          r.version === undefined ? 'none' : `v${r.version}`,
          utc(r.updatedAt ?? r.createdAt).slice(0, 19),
        ]),
      ])
    case 'creddefs':
      return table([
        ['credential definition', 'type', 'tag', 'schema', 'created (UTC)'],
        ...ledger.credDefs.map(({ id, value }) => [
          nameOf(labels, id),
          typeShort(value.type),
          value.tag ?? '',
          shortId(value.schemaId),
          utc(value.createdAt).slice(0, 19),
        ]),
      ])
    case 'schemas':
      return table([
        ['schema', 'name', 'version', 'attributes', 'created (UTC)'],
        ...ledger.schemas.map(({ id, value }) => [
          nameOf(labels, id),
          value.name,
          value.version,
          value.attrNames.join(', '),
          utc(value.createdAt).slice(0, 19),
        ]),
      ])
    case 'dids':
      return table([
        ['DID', 'status', 'created (UTC)'],
        ...ledger.dids.map(({ id, value }) => [nameOf(labels, id), value.status, utc(value.createdAt).slice(0, 19)]),
      ])
  }
}

export function showText(registry: Registry, history: Revision[], labels: Labels): string {
  const state = registry.version === undefined ? 'no entry written yet' : `v${registry.version}, written ${utc(registry.updatedAt)} UTC`
  const content =
    registry.profile === 'v1'
      ? `revoked     ${registry.revoked?.length ? indexList(registry.revoked) : 'none'} (of ${registry.maxCredNum})`
      : `accumulator ${registry.accumulator ?? ''}`
  return [
    `Revocation registry ${labels[registry.id] ?? ''}`.trimEnd(),
    `id          ${registry.id}`,
    `issuer      ${nameOf(labels, registry.issuerId)}`,
    `profile     AnonCreds ${registry.profile}, ${registry.type}, ${registry.maxCredNum} credentials`,
    `cred def    ${registry.credDefId}`,
    `state       ${state}`,
    ...(registry.version === undefined ? [] : [content]),
    '',
    table([
      ['version', 'block', 'time (UTC)', 'tx', 'change'],
      ...history.map((r) => [`v${r.version}`, String(r.block), utc(r.timestamp), r.txId.slice(0, 8), r.change]),
    ]),
  ].join('\n')
}

function cellText(cell: Cell): string {
  switch (cell.kind) {
    case 'absent':
      return '-'
    case 'unchanged':
      return `v${cell.version} unchanged`
    default:
      return `v${cell.revision.version} ${cell.revision.change} (tx ${cell.revision.txId.slice(0, 8)})`
  }
}

export function compareText(registries: Registry[], rows: BlockRow[], labels: Labels): string {
  return table([
    ['block', 'time (UTC)', ...registries.map((r) => nameOf(labels, r.id)), ''],
    ...rows.map((row) => [
      String(row.block),
      utc(row.timestamp),
      ...row.cells.map(cellText),
      row.updated ? `${row.updated} of ${row.existing} updated` : '',
    ]),
    ['now', '', ...registries.map((r) => (r.version === undefined ? '-' : `v${r.version}`)), ''],
  ])
}
