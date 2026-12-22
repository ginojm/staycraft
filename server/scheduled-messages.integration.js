import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'

const adminUrl = process.env.TEST_DATABASE_URL
const admin = new pg.Client({ connectionString: adminUrl })
const database = `staycraft_scheduled_${randomUUID().replaceAll('-', '')}`
const url = new URL(adminUrl)
url.pathname = `/${database}`

if (process.env.TEST_SCHEDULED_MODE === 'disabled') {
  process.env.DATABASE_URL = adminUrl
  const { pool } = await import('./db.js')
  const { runScheduledMessagesOnce } = await import('./scheduled-messages.js')
  assert.deepEqual(await runScheduledMessagesOnce(), { enabled: false, skipped: true, reason: 'disabled' })
  await pool.end()
  process.exit(0)
}

await admin.connect()
let testPool
try {
  await admin.query(`CREATE DATABASE "${database}"`)
  const migration = spawnSync(process.execPath, ['server/migrate.js'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url.href, APP_ENV: 'staging', NODE_ENV: 'production', ENABLE_SCHEDULED_MESSAGES: 'true' },
    encoding: 'utf8',
  })
  assert.equal(migration.status, 0, migration.stderr)
  process.env.DATABASE_URL = url.href
  process.env.APP_ENV = 'staging'
  process.env.NODE_ENV = 'production'
  process.env.ENABLE_SCHEDULED_MESSAGES = 'true'
  const { pool } = await import('./db.js')
  testPool = pool
  const { deliverScheduledMessage, runScheduledMessagesOnce } = await import('./scheduled-messages.js')
  const owner = '10000000-0000-4000-8000-000000000001'
  const guest = '10000000-0000-4000-8000-000000000002'
  const listing = '20000000-0000-4000-8000-000000000001'
  const otherListing = '20000000-0000-4000-8000-000000000002'

  const template = async (event = 'arrival', hours = 720, sendTime = null) => {
    const result = await pool.query(`INSERT INTO scheduled_messages (owner_id,name,body,event,hours_before,enabled,send_time)
      VALUES ($1,$2,'Message {{voyageur}} pour {{logement}}',$3,$4,true,$5) RETURNING id`, [owner, `test-${randomUUID()}`, event, hours, sendTime])
    await pool.query('INSERT INTO scheduled_message_listings (template_id,listing_id) VALUES ($1,$2)', [result.rows[0].id, listing])
    return result.rows[0].id
  }
  const reservation = async (listingId, status = 'confirmed', offset = 0) => {
    const result = await pool.query(`INSERT INTO reservations (listing_id,guest_id,check_in,check_out,guests,price_per_night,total_amount,status,created_at)
      VALUES ($1,$2,current_date + $3::int,current_date + $4::int,1,100,100,$5,now()-interval '2 days') RETURNING id`, [listingId, guest, offset, offset + 2, status])
    return result.rows[0].id
  }
  const deliveryCount = async (templateId, reservationId) => Number((await pool.query('SELECT count(*)::int AS count FROM scheduled_message_deliveries WHERE template_id=$1 AND reservation_id=$2', [templateId, reservationId])).rows[0].count)

  // Existing reservations are eligible even when the template was created later.
  const existingReservation = await reservation(listing, 'confirmed', -5)
  const existingTemplate = await template('arrival', 720)
  const firstRun = await runScheduledMessagesOnce({ trigger: 'startup', sanitize: (value) => value })
  assert.equal(firstRun.sent >= 1, true)
  assert.equal(await deliveryCount(existingTemplate, existingReservation), 1)

  // Restart/retry and concurrent worker/manual execution remain idempotent.
  assert.equal((await runScheduledMessagesOnce({ trigger: 'startup', sanitize: (value) => value })).sent, 0)
  const concurrentReservation = await reservation(listing, 'confirmed', 3)
  const concurrentTemplate = await template('confirmed', 0)
  const concurrent = await Promise.all([
    deliverScheduledMessage(concurrentTemplate, concurrentReservation, (value) => value),
    runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value }),
  ])
  assert.equal(concurrent.filter(Boolean).length + concurrent.filter((result) => result?.sent > 0).length >= 1, true)
  assert.equal(await deliveryCount(concurrentTemplate, concurrentReservation), 1)

  // Time-zone-specific immediate scheduling and completed departure catch-up.
  const martiniqueReservation = await reservation(listing, 'confirmed', -1)
  const martiniqueTemplate = await template('arrival', 0, '00:00')
  await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })
  assert.equal(await deliveryCount(martiniqueTemplate, martiniqueReservation), 1)
  const completedReservation = await reservation(listing, 'completed', 9)
  const departureTemplate = await template('departure', 720)
  await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })
  assert.equal(await deliveryCount(departureTemplate, completedReservation), 1)

  // Cancelled reservations and unrelated listings are never selected.
  const cancelledReservation = await reservation(listing, 'cancelled', 12)
  const cancelledTemplate = await template('arrival', 720)
  const unrelatedReservation = await reservation(otherListing, 'confirmed', 15)
  const unrelatedTemplate = await template('arrival', 720)
  await pool.query('DELETE FROM scheduled_message_listings WHERE template_id=$1', [unrelatedTemplate])
  await pool.query('INSERT INTO scheduled_message_listings (template_id,listing_id) VALUES ($1,$2)', [unrelatedTemplate, listing])
  await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })
  assert.equal(await deliveryCount(cancelledTemplate, cancelledReservation), 0)
  assert.equal(await deliveryCount(unrelatedTemplate, unrelatedReservation), 0)

  // A failed SQL/message transaction leaves no delivery claim and is retried successfully.
  const retryReservation = await reservation(listing, 'confirmed', 18)
  const retryTemplate = await template('arrival', 720)
  await pool.query('UPDATE scheduled_messages SET body=$2 WHERE id=$1', [retryTemplate, 'x'.repeat(5001)])
  const failed = await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })
  assert.equal(failed.failed >= 1, true)
  assert.equal(await deliveryCount(retryTemplate, retryReservation), 0)
  await pool.query("UPDATE scheduled_messages SET body='Retry {{voyageur}}' WHERE id=$1", [retryTemplate])
  await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })
  assert.equal(await deliveryCount(retryTemplate, retryReservation), 1)

  const state = await pool.query('SELECT last_status,last_eligible_count,last_sent_count FROM scheduled_message_worker_state WHERE id=true')
  assert.equal(state.rows[0].last_status, 'completed')
  assert.ok(state.rows[0].last_eligible_count >= 0)
  assert.ok(state.rows[0].last_sent_count >= 0)
  const runs = await pool.query('SELECT count(*)::int AS count FROM scheduled_message_runs')
  assert.ok(runs.rows[0].count >= 6)
} finally {
  await testPool?.end().catch(() => {})
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => {})
  await admin.end()
}
