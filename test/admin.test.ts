import assert from 'node:assert/strict'
import { test } from 'node:test'

import { alignByBlock, describeChanges, type Revision } from '../admin/ledger.js'

const tx = (n: number) => `${n}`.padStart(64, '0')

test('a v1 history says which indexes each revision revoked or reinstated', () => {
  const revisions = describeChanges([
    { version: 0, txId: tx(1), timestamp: '2026-12-07T10:00:00Z', block: 10, revocationList: [0, 0, 0, 0] },
    { version: 1, txId: tx(2), timestamp: '2026-12-07T10:00:01Z', block: 11, revocationList: [0, 1, 1, 0] },
    { version: 2, txId: tx(3), timestamp: '2026-12-07T10:00:02Z', block: 12, revocationList: [0, 1, 0, 1] },
    { version: 3, txId: tx(4), timestamp: '2026-12-07T10:00:03Z', block: 13, revocationList: [0, 1, 0, 1] },
  ])
  assert.deepEqual(
    revisions.map((r) => r.change),
    ['created', 'revoked #1, #2', 'revoked #3, reinstated #2', 'list unchanged']
  )
  assert.deepEqual(revisions[2].revoked, [1, 3])
})

test('a v2 history can only say whether the accumulator moved', () => {
  const revisions = describeChanges([
    { version: 0, txId: tx(1), timestamp: '2026-12-07T10:00:00Z', block: 10, accumValue: 'aa' },
    { version: 1, txId: tx(2), timestamp: '2026-12-07T10:00:01Z', block: 11, accumValue: 'bb' },
  ])
  assert.deepEqual(
    revisions.map((r) => r.change),
    ['created', 'accumulator updated']
  )
})

const revision = (version: number, block: number): Revision => ({
  version,
  block,
  txId: tx(block * 10 + version),
  timestamp: `2026-12-07T10:00:${String(block).padStart(2, '0')}Z`,
  change: version ? 'revoked #1' : 'created',
})

test('aligning two races: unguarded both registries move in one block, guarded only one', () => {
  const unguarded = alignByBlock([
    [revision(0, 1), revision(1, 3)],
    [revision(0, 2), revision(1, 3)],
  ])
  assert.deepEqual(
    unguarded.map((row) => [row.block, row.cells.map((cell) => cell.kind), `${row.updated}/${row.existing}`]),
    [
      [1, ['created', 'absent'], '0/0'],
      [2, ['unchanged', 'created'], '0/1'],
      [3, ['updated', 'updated'], '2/2'],
    ]
  )

  const guarded = alignByBlock([[revision(0, 1), revision(1, 3)], [revision(0, 2)]])
  const race = guarded.at(-1)!
  assert.equal(race.block, 3)
  assert.deepEqual(race.cells, [
    { kind: 'updated', revision: revision(1, 3) },
    { kind: 'unchanged', version: 0 },
  ])
  assert.equal(`${race.updated}/${race.existing}`, '1/2')
})
