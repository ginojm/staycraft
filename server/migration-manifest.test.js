import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expectedMigrationNames, verifyMigrationHistory } from './migration-manifest.js'

test('bundled migration manifest is ordered and includes historical 023', () => {
  const names = expectedMigrationNames()
  assert.equal(names[22], '023_channel_manager.sql')
  assert.equal(names[23], '024_scheduled_message_send_time.sql')
  assert.equal(names[24], '025_scheduled_message_immediate.sql')
  assert.equal(verifyMigrationHistory(names.map((name) => ({ name })), names, { complete: true }), names.length)
  const future = [...names, '026_future_change.sql']
  assert.equal(verifyMigrationHistory(future.map((name) => ({ name })), future, { complete: true }), future.length)
})

test('migration history rejects missing, unknown, duplicate and out-of-order names', () => {
  const expected = ['001_first.sql', '002_second.sql', '003_third.sql']
  assert.equal(verifyMigrationHistory([{ name: expected[0] }], expected), 1)
  assert.throws(() => verifyMigrationHistory([{ name: expected[0] }], expected, { complete: true }), /Missing applied migration: 002/)
  assert.throws(() => verifyMigrationHistory([{ name: expected[0] }, { name: expected[2] }], expected), /order mismatch/)
  assert.throws(() => verifyMigrationHistory([{ name: expected[0] }, { name: '004_unknown.sql' }], expected), /Unknown applied migration/)
  assert.throws(() => verifyMigrationHistory([{ name: expected[0] }, { name: expected[0] }], expected), /Duplicate applied migration/)
})
