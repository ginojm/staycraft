import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

const feed = (uid, start, end) => `BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:${uid}\nDTSTART;VALUE=DATE:${start}\nDTEND;VALUE=DATE:${end}\nEND:VEVENT\nEND:VCALENDAR`
const empty = 'BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR'

test('calendar sync is atomic, conservative, owner-isolated and blocks booking dates', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const database = `staycraft_calendar_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url = new URL(process.env.TEST_DATABASE_URL)
    url.pathname = `/${database}`
    const env = { ...process.env, DATABASE_URL: url.href, APP_ENV: 'staging', STRIPE_MODE: 'disabled', ENABLE_CALENDAR_SYNC: 'false', CALENDAR_SYNC_LOOKAHEAD_DAYS: '3650', CALENDAR_URL_ENCRYPTION_KEY: randomBytes(32).toString('hex'), JWT_SECRET: 'test_calendar_only_long_random_placeholder_123456', NODE_ENV: 'test', STAYCRAFT_TEST_NO_LISTEN: '1' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { cwd: process.cwd(), env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr)
    Object.assign(process.env, env)
    const { pool } = await import('./db.js')
    const { encryptUrl } = await import('./calendar-ical.js')
    const { syncCalendarConnection } = await import('./calendar-sync.js')
    const { availability } = await import('./calendar-availability.js')
    const { app, completeStripeCheckout, stopBackgroundTasksForTests } = await import('./index.js')
    const listingId = '20000000-0000-4000-8000-000000000001'
    const hostId = '10000000-0000-4000-8000-000000000001'
    const otherId = '10000000-0000-4000-8000-000000000002'
    const id = randomUUID()
    let api
    try {
      await pool.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [hostId])
      await pool.query(`INSERT INTO calendar_connections (id, listing_id, platform, name, encrypted_url) VALUES ($1, $2, 'airbnb', 'Test', $3)`, [id, listingId, encryptUrl('https://calendar.example.com/feed')])
      let body = feed('external-a', '20350110', '20350112')
      const fetchFeed = async () => ({ body })
      assert.equal((await syncCalendarConnection(id, { fetch: fetchFeed })).outcome, 'success')
      assert.equal((await availability(pool, listingId, '2035-01-11', '2035-01-12')).available, false)
      body = feed('external-a', '20350115', '20350117')
      await syncCalendarConnection(id, { fetch: fetchFeed })
      assert.equal((await availability(pool, listingId, '2035-01-11', '2035-01-12')).available, true)
      assert.equal((await availability(pool, listingId, '2035-01-16', '2035-01-17')).available, false)
      await assert.rejects(syncCalendarConnection(id, { fetch: async () => { throw new Error('network failure') } }), /network failure/)
      assert.equal((await availability(pool, listingId, '2035-01-16', '2035-01-17')).available, false, 'failed sync must keep last occupancy')
      await assert.rejects(syncCalendarConnection(id, { fetch: async () => ({ body: 'invalid calendar' }) }), /Invalid iCalendar/)
      assert.equal((await availability(pool, listingId, '2035-01-16', '2035-01-17')).available, false, 'invalid feed must keep last occupancy')
      body = 'BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:external-a\nSTATUS:CANCELLED\nEND:VEVENT\nEND:VCALENDAR'
      await syncCalendarConnection(id, { fetch: fetchFeed })
      assert.equal((await availability(pool, listingId, '2035-01-16', '2035-01-17')).available, true, 'cancellation must release the dates')
      body = feed('external-a', '20350115', '20350117')
      await syncCalendarConnection(id, { fetch: fetchFeed })
      body = empty
      await syncCalendarConnection(id, { fetch: fetchFeed })
      assert.equal((await availability(pool, listingId, '2035-01-16', '2035-01-17')).available, true, 'valid empty calendar may clear occupancy')
      body = feed('external-b', '20350120', '20350122')
      await pool.query(`INSERT INTO reservations (listing_id, guest_id, check_in, check_out, guests, price_per_night, total_amount, status)
        VALUES ($1, $2, '2035-01-21', '2035-01-23', 1, 100, 100, 'confirmed')`, [listingId, otherId])
      await syncCalendarConnection(id, { fetch: fetchFeed })
      assert.equal((await pool.query("SELECT count(*)::int AS n FROM calendar_conflicts WHERE listing_id = $1 AND status = 'open'", [listingId])).rows[0].n, 1)
      const concurrent = await Promise.all([syncCalendarConnection(id, { fetch: async () => { await new Promise((resolve) => setTimeout(resolve, 80)); return { body } } }), syncCalendarConnection(id, { fetch: fetchFeed })])
      assert.equal(concurrent.filter((result) => result.busy).length, 1)
      const draftId = randomUUID()
      const sessionId = `cs_test_${randomUUID().replaceAll('-', '')}`
      const payload = { listingId, checkIn: '2035-03-10', checkOut: '2035-03-12', guests: 1, price: 90, serviceFee: 10, cleaningFee: 0, total: 100, addons: [] }
      await pool.query('INSERT INTO checkout_drafts (id, guest_id, payload, stripe_session_id) VALUES ($1, $2, $3, $4)', [draftId, otherId, payload, sessionId])
      let startFetch
      const fetchStarted = new Promise((resolve) => { startFetch = resolve })
      const importRace = syncCalendarConnection(id, { fetch: async () => { startFetch(); await new Promise((resolve) => setTimeout(resolve, 80)); return { body: feed('race', '20350310', '20350312') } } })
      await fetchStarted
      let refunds = 0
      const paid = { id: sessionId, payment_status: 'paid', amount_total: 10000, currency: 'eur', payment_intent: 'pi_calendar_mock', metadata: { draftId } }
      const paymentRace = completeStripeCheckout(paid, { pool, stripe: { refunds: { create: async () => { refunds++; return { id: 're_calendar_mock', status: 'succeeded' } } } }, sendConfirmation: async () => { throw new Error('No email expected') } })
      await importRace
      await assert.rejects(paymentRace, /unavailable calendar dates/)
      assert.equal(refunds, 1)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM reservations WHERE check_in = $1 AND listing_id = $2', ['2035-03-10', listingId])).rows[0].n, 0)
      assert.equal((await pool.query('SELECT status FROM calendar_payment_reconciliations WHERE session_id = $1', [sessionId])).rows[0].status, 'refunded')
      api = app.listen(0, '127.0.0.1')
      await new Promise((resolve) => api.once('listening', resolve))
      const base = `http://127.0.0.1:${api.address().port}/api`
      const auth = (userId) => ({ authorization: `Bearer ${jwt.sign({ sub: userId }, env.JWT_SECRET, { expiresIn: '1h', issuer: 'foyaltoloman-api' })}`, 'content-type': 'application/json' })
      const forbidden = await fetch(`${base}/channel`, { headers: auth(otherId) })
      assert.deepEqual((await forbidden.json()).connections, [])
      const allowed = await fetch(`${base}/channel`, { headers: auth(hostId) })
      const ownerData = await allowed.json()
      assert.equal(ownerData.connections.length, 1)
      assert.equal(ownerData.capabilities.syncEnabled, false)
      const blockedManualSync = await fetch(`${base}/channel/connections/${id}/sync`, { method: 'POST', headers: auth(hostId) })
      assert.equal(blockedManualSync.status, 503)
      const blockedConnectionTest = await fetch(`${base}/channel/connections/test`, { method: 'POST', headers: auth(hostId), body: JSON.stringify({ listingId, url: 'https://calendar.example.com/feed' }) })
      assert.equal(blockedConnectionTest.status, 503)
      const tokenResponse = await fetch(`${base}/channel/listings/${listingId}/export-token`, { method: 'POST', headers: auth(hostId) })
      assert.equal(tokenResponse.status, 201)
      const path = (await tokenResponse.json()).path
      const exportResponse = await fetch(`http://127.0.0.1:${api.address().port}${path}`)
      const exported = await exportResponse.text()
      assert.equal(exportResponse.status, 200)
      assert.doesNotMatch(exported, /external-b|email|Stripe/i)
      const revoke = await fetch(`${base}/channel/listings/${listingId}/export-token`, { method: 'DELETE', headers: auth(hostId) })
      assert.equal(revoke.status, 200)
      assert.equal((await fetch(`http://127.0.0.1:${api.address().port}${path}`)).status, 404)
      const unauthorizedBlock = await fetch(`${base}/channel/blocks`, { method: 'POST', headers: auth(otherId), body: JSON.stringify({ listingId, checkIn: '2035-02-01', checkOut: '2035-02-02', kind: 'manual' }) })
      assert.equal(unauthorizedBlock.status, 403)
      const block = await fetch(`${base}/channel/blocks`, { method: 'POST', headers: auth(hostId), body: JSON.stringify({ listingId, checkIn: '2035-02-01', checkOut: '2035-02-02', kind: 'manual' }) })
      assert.equal(block.status, 201)
      assert.equal((await availability(pool, listingId, '2035-02-01', '2035-02-02')).available, false)
    } finally {
      if (api) await new Promise((resolve) => api.close(resolve))
      await stopBackgroundTasksForTests()
      await pool.end()
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.end()
  }
})
