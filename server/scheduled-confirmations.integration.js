import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'

const adminUrl = process.env.TEST_DATABASE_URL
const admin = new pg.Client({ connectionString: adminUrl })
const database = `staycraft_confirmed_${randomUUID().replaceAll('-', '')}`
const url = new URL(adminUrl)
url.pathname = `/${database}`
const cutoff = new Date(Date.now() - 60_000).toISOString()
let pool

await admin.connect()
try {
  await admin.query(`CREATE DATABASE "${database}"`)
  const migration = spawnSync(process.execPath, ['server/migrate.js'], {
    cwd: process.cwd(), encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url.href, APP_ENV: 'staging', ENABLE_SCHEDULED_MESSAGES: 'true', SCHEDULED_CONFIRMATIONS_NOT_BEFORE: cutoff },
  })
  assert.equal(migration.status, 0, migration.stderr)
  process.env.DATABASE_URL = url.href
  process.env.APP_ENV = 'staging'
  process.env.ENABLE_SCHEDULED_MESSAGES = 'true'
  process.env.SCHEDULED_CONFIRMATIONS_NOT_BEFORE = cutoff
  ;({ pool } = await import('./db.js'))
  const { deliverScheduledMessage, runScheduledMessagesOnce } = await import('./scheduled-messages.js')
  const owner = randomUUID()
  const guest = randomUUID()
  const listing = randomUUID()
  await pool.query(`INSERT INTO users (id,full_name,email) VALUES ($1,'Owner',$3),($2,'Guest',$4)`, [owner, guest, `owner-${owner}@test.invalid`, `guest-${guest}@test.invalid`])
  await pool.query(`INSERT INTO listings (id,host_id,title,description,city,category,price_per_night,cover_image_url)
    VALUES ($1,$2,'Test listing','Test description','Fort-de-France','house',100,'')`, [listing, owner])
  const template = (event = 'confirmed', enabled = true) => pool.query(`INSERT INTO scheduled_messages (owner_id,name,body,event,enabled)
    VALUES ($1,$2,'Confirmation {{voyageur}}',$3,$4) RETURNING id`, [owner, `test-${randomUUID()}`, event, enabled]).then(async ({ rows }) => {
    await pool.query('INSERT INTO scheduled_message_listings (template_id,listing_id) VALUES ($1,$2)', [rows[0].id, listing])
    return rows[0].id
  })
  const reservation = (createdAt, status = 'confirmed', offset = 0) => pool.query(`INSERT INTO reservations
    (listing_id,guest_id,check_in,check_out,guests,price_per_night,total_amount,status,created_at)
    VALUES ($1,$2,current_date+$3::int,current_date+$4::int,1,100,100,$5,$6) RETURNING id`, [listing, guest, offset, offset + 1, status, createdAt]).then(({ rows }) => rows[0].id)
  const count = (templateId, reservationId) => pool.query('SELECT count(*)::int AS n FROM scheduled_message_deliveries WHERE template_id=$1 AND reservation_id=$2', [templateId, reservationId]).then(({ rows }) => rows[0].n)

  // Keep the arrival message due at every UTC execution time: a 24-hour
  // reminder for tomorrow depends on the wall-clock hour and made this
  // integration fixture flaky around midnight.
  const old = await reservation(new Date(Date.parse(cutoff) - 60_000).toISOString(), 'confirmed', 0)
  const exact = await reservation(cutoff, 'confirmed', 3)
  const fresh = await reservation(new Date(Date.parse(cutoff) + 60_000).toISOString(), 'confirmed', 5)
  const cancelled = await reservation(new Date(Date.parse(cutoff) + 60_000).toISOString(), 'cancelled', 7)
  const confirmedTemplate = await template()
  const result = await runScheduledMessagesOnce({ trigger: 'startup', sanitize: (value) => value })
  assert.equal(result.failed, 0)
  assert.equal(await count(confirmedTemplate, old), 0)
  assert.equal(await count(confirmedTemplate, exact), 1)
  assert.equal(await count(confirmedTemplate, fresh), 1)
  assert.equal(await count(confirmedTemplate, cancelled), 0)
  assert.equal((await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })).sent, 0)
  assert.equal((await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })).sent, 0)

  const manualTemplate = await template('manual')
  assert.equal(await deliverScheduledMessage(manualTemplate, old, (value) => value, { automatic: false }), true)
  const arrivalTemplate = await template('arrival')
  assert.equal((await runScheduledMessagesOnce({ trigger: 'interval', sanitize: (value) => value })).failed, 0)
  assert.equal(await count(arrivalTemplate, old), 1)
} finally {
  await pool?.end().catch(() => {})
  await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch(() => {})
  await admin.end()
}
