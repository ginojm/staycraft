import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expectedMigrationNames, verifyMigrationHistory } from './migration-manifest.js'

test('bundled migration manifest is ordered and includes historical 023', () => {
  const names = expectedMigrationNames()
  const historical = [
    '023_channel_manager.sql',
    '024_scheduled_message_send_time.sql',
    '025_scheduled_message_immediate.sql',
  ]
  assert.deepEqual(names.slice(names.indexOf(historical[0]), names.indexOf(historical.at(-1)) + 1), historical)
  assert.equal(verifyMigrationHistory(names.map((name) => ({ name })), names, { complete: true }), names.length)
  const futureName = `${String(names.length + 1).padStart(3, '0')}_future_change.sql`
  const future = [...names, futureName]
  assert.equal(verifyMigrationHistory(future.map((name) => ({ name })), future, { complete: true }), future.length)
})

const rows = (names) => names.map((name) => ({ name }))

test('complete migration history is accepted', () => {
  const expected = expectedMigrationNames()
  assert.equal(verifyMigrationHistory(rows(expected), expected, { complete: true }), expected.length)
})

test('missing last migration reports its exact dynamic name', () => {
  const expected = expectedMigrationNames()
  assert.throws(() => verifyMigrationHistory(rows(expected.slice(0, -1)), expected, { complete: true }),
    { message: `Missing applied migration: ${expected.at(-1)}` })
})

test('missing intermediate migration reports an order mismatch', () => {
  const expected = expectedMigrationNames()
  const index = Math.floor(expected.length / 2)
  assert.throws(() => verifyMigrationHistory(rows(expected.filter((_, position) => position !== index)), expected, { complete: true }),
    { message: `Migration order mismatch: expected ${expected[index]} before ${expected[index + 1]}` })
})

test('unknown migration is rejected by exact name', () => {
  const expected = expectedMigrationNames()
  const unknown = '000_unknown.sql'
  assert.throws(() => verifyMigrationHistory(rows([...expected, unknown]), expected, { complete: true }),
    { message: `Unknown applied migration: ${unknown}` })
})

test('duplicate migration is rejected by exact name', () => {
  const expected = expectedMigrationNames()
  assert.throws(() => verifyMigrationHistory(rows([...expected, expected.at(-1)]), expected, { complete: true }),
    { message: `Duplicate applied migration: ${expected.at(-1)}` })
})

test('out-of-order migrations are rejected by exact names', () => {
  const expected = expectedMigrationNames()
  const applied = [...expected]
  ;[applied[1], applied[2]] = [applied[2], applied[1]]
  assert.throws(() => verifyMigrationHistory(rows(applied), expected, { complete: true }),
    { message: `Migration order mismatch: expected ${expected[1]} before ${expected[2]}` })
})
