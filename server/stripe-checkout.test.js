import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import Stripe from 'stripe'
import jwt from 'jsonwebtoken'

test('Stripe reconciliation is atomic and concurrent notifications send one confirmation', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const dbName = `staycraft_stripe_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`)
    const url = new URL(process.env.TEST_DATABASE_URL)
    url.pathname = `/${dbName}`
    const env = { ...process.env, DATABASE_URL: url.href, APP_ENV: 'staging', STRIPE_MODE: 'test', ENABLE_STRIPE_PAYMENTS: 'true', STRIPE_SECRET_KEY: 'sk_test_mock_only', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock_only', STRIPE_WEBHOOK_SECRET: 'whsec_mock_only', JWT_SECRET: 'test_only_long_random_placeholder_1234567890', NODE_ENV: 'test', STAYCRAFT_TEST_NO_LISTEN: '1' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { cwd: process.cwd(), env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr)
    Object.assign(process.env, env)
    const { pool } = await import('./db.js')
    const { completeStripeCheckout, app, setStripeClientForTests, setBookingConfirmationForTests, stopBackgroundTasksForTests } = await import('./index.js')
    let emails = 0
    const refunds = new Set()
    const mockStripe = new Stripe('sk_test_mock_only')
    mockStripe.refunds.create = async (_data, options) => { refunds.add(options.idempotencyKey); return { id: 're_mock', status: 'succeeded' } }
    setStripeClientForTests(mockStripe)
    setBookingConfirmationForTests(async () => { emails++; return true })
    const dependencies = { pool, stripe: mockStripe, sendConfirmation: async () => { emails++; return true } }
    try {
      const guest = randomUUID()
      const draft = randomUUID()
      const sessionId = `cs_test_${randomUUID().replaceAll('-', '')}`
      await pool.query('INSERT INTO users (id,full_name,email) VALUES ($1,$2,$3)', [guest, 'Stripe Guest', `${guest}@example.invalid`])
      const payload = { listingId: '20000000-0000-4000-8000-000000000001', checkIn: '2035-01-10', checkOut: '2035-01-11', guests: 1, price: 90, serviceFee: 10, cleaningFee: 0, total: 100, addons: [] }
      // Migration 035 masks all host listings by default. This fixture explicitly
      // publishes the listing so the test reaches the calendar-conflict contract.
      await pool.query("UPDATE listings SET status='published' WHERE id=$1", [payload.listingId])
      assert.equal((await pool.query('SELECT status FROM listings WHERE id=$1', [payload.listingId])).rows[0].status, 'published')
      await pool.query('INSERT INTO checkout_drafts (id,guest_id,payload,stripe_session_id) VALUES ($1,$2,$3,$4)', [draft,guest,payload,sessionId])
      const session = { id: sessionId, payment_status: 'paid', amount_total: 10000, currency: 'eur', payment_intent: 'pi_mock', metadata: { draftId: draft } }
      mockStripe.checkout.sessions.retrieve = async () => session
      const event = JSON.stringify({ id: `evt_${randomUUID()}`, livemode: false, type: 'checkout.session.completed', data: { object: session } })
      const signature = mockStripe.webhooks.generateTestHeaderString({ payload: event, secret: env.STRIPE_WEBHOOK_SECRET })
      const api = app.listen(0, '127.0.0.1')
      try {
        await new Promise((resolve) => api.once('listening', resolve))
        const base = `http://127.0.0.1:${api.address().port}/api`
        const token = jwt.sign({ sub: guest }, env.JWT_SECRET, { expiresIn: '1h', issuer: 'foyaltoloman-api' })
        const responses = await Promise.all([
          fetch(`${base}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: event }),
          fetch(`${base}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, body: event }),
          fetch(`${base}/payments/verify`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ sessionId }) }),
        ])
        assert.deepEqual(responses.map((response) => response.status), [200, 200, 200])
        const unsigned = await fetch(`${base}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: event })
        assert.equal(unsigned.status, 400)
        const liveEvent = JSON.stringify({ id: `evt_${randomUUID()}`, livemode: true, type: 'checkout.session.completed', data: { object: session } })
        const liveSignature = mockStripe.webhooks.generateTestHeaderString({ payload: liveEvent, secret: env.STRIPE_WEBHOOK_SECRET })
        const liveResponse = await fetch(`${base}/stripe/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': liveSignature }, body: liveEvent })
        assert.equal(liveResponse.status, 400)
        const calendarConnection = randomUUID()
        await pool.query(`INSERT INTO calendar_connections (id, listing_id, platform, name, encrypted_url, last_success_at)
          VALUES ($1, $2, 'custom', 'Test', 'mock-only', now())`, [calendarConnection, payload.listingId])
        await pool.query(`INSERT INTO calendar_external_events (connection_id, uid, check_in, check_out)
          VALUES ($1, 'external-test', '2035-02-10', '2035-02-12')`, [calendarConnection])
        const blockedBooking = await fetch(`${base}/bookings`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ listingId: payload.listingId, checkIn: '2035-02-10', checkOut: '2035-02-11', guests: 1 }) })
        assert.equal(blockedBooking.status, 409)
        const published = await fetch(`${base}/listings?checkIn=2035-02-10&checkOut=2035-02-11`)
        assert.equal((await published.json()).listings.some((listing) => listing.id === payload.listingId), false)
        const availability = await fetch(`${base}/listings/${payload.listingId}/availability`)
        assert.equal((await availability.json()).blocked.some((period) => period.source === 'external'), true)
      } finally { await new Promise((resolve) => api.close(resolve)) }
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM reservations WHERE guest_id=$1',[guest])).rows[0].n, 1)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM payment_transactions WHERE provider_payment_id=$1',[sessionId])).rows[0].n, 1)
      assert.equal(emails, 1)
      assert.equal(refunds.size, 0)
      await pool.query('DELETE FROM checkout_drafts WHERE id=$1',[draft])
      await completeStripeCheckout(session, dependencies)
      assert.equal(emails, 1)
      await assert.rejects(completeStripeCheckout({ ...session, amount_total: 10001 }, dependencies), /amount mismatch/)
      await assert.rejects(completeStripeCheckout({ ...session, currency: 'usd' }, dependencies), /amount mismatch/)
      await assert.rejects(completeStripeCheckout({ ...session, metadata: { reservationId: randomUUID() } }, dependencies), /metadata mismatch/)
      await assert.rejects(completeStripeCheckout({ ...session, id: `cs_test_${randomUUID()}`, metadata: {} }, dependencies), /no reservationId or draftId/)
      const competingDraft = randomUUID()
      const competingSessionId = `cs_test_${randomUUID().replaceAll('-', '')}`
      await pool.query('INSERT INTO checkout_drafts (id,guest_id,payload,stripe_session_id) VALUES ($1,$2,$3,$4)', [competingDraft, guest, payload, competingSessionId])
      const conflictingPayment = { ...session, id: competingSessionId, metadata: { draftId: competingDraft } }
      await assert.rejects(completeStripeCheckout(conflictingPayment, dependencies))
      await completeStripeCheckout(conflictingPayment, dependencies)
      assert.equal(refunds.size, 1, 'refund retries must reuse the same Stripe idempotency key')
      assert.equal((await pool.query('SELECT status FROM calendar_payment_reconciliations WHERE session_id = $1', [competingSessionId])).rows[0].status, 'refunded')
      assert.equal((await pool.query('SELECT reservation_id FROM checkout_drafts WHERE id=$1', [competingDraft])).rows[0].reservation_id, null)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM reservations WHERE guest_id=$1',[guest])).rows[0].n, 1)
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM payment_transactions WHERE reservation_id IN (SELECT id FROM reservations WHERE guest_id=$1)',[guest])).rows[0].n, 1)
    } finally { await stopBackgroundTasksForTests(); await pool.end() }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    await admin.end()
  }
})
