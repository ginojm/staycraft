import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'

test('scheduled message worker is automatic, idempotent and recoverable in staging/production runtime', { skip: !process.env.TEST_DATABASE_URL }, () => {
  const env = { ...process.env, APP_ENV: 'staging', NODE_ENV: 'production', ENABLE_SCHEDULED_MESSAGES: 'true', TEST_SCHEDULED_MODE: 'enabled' }
  const enabled = spawnSync(process.execPath, ['server/scheduled-messages.integration.js'], { cwd: process.cwd(), env, encoding: 'utf8' })
  assert.equal(enabled.status, 0, `${enabled.stdout}\n${enabled.stderr}`)
  const disabled = spawnSync(process.execPath, ['server/scheduled-messages.integration.js'], { cwd: process.cwd(), env: { ...env, ENABLE_SCHEDULED_MESSAGES: 'false', TEST_SCHEDULED_MODE: 'disabled' }, encoding: 'utf8' })
  assert.equal(disabled.status, 0, `${disabled.stdout}\n${disabled.stderr}`)
})
