import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('host listing drafts are authenticated, resumable, owner-isolated and duplicate safely', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  process.env.NODE_ENV = 'test'
  process.env.STAYCRAFT_TEST_NO_LISTEN = '1'
  process.env.ENABLE_SCHEDULED_MESSAGES = 'false'
  process.env.JWT_SECRET ||= 'test-only-host-listing-secret-which-is-long-enough'
  const { app, pool, stopBackgroundTasksForTests } = await import('./index.js')
  const userId = randomUUID()
  const otherUserId = randomUUID()
  const sourceId = randomUUID()
  const server = app.listen(0)
  const request = async (path, token, options = {}) => fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(options.headers ?? {}) } })
  const tokenFor = (id) => jwt.sign({}, process.env.JWT_SECRET, { subject: id, issuer: 'foyaltoloman-api' })
  const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await db.connect()
  try {
    await db.query('INSERT INTO users (id,full_name,email,email_verified_at) VALUES ($1,$2,$3,now()),($4,$5,$6,now())', [userId, 'Host Test', `${userId}@example.test`, otherUserId, 'Other Test', `${otherUserId}@example.test`])
    await db.query(`INSERT INTO listings (id,host_id,title,description,city,region,country,category,price_per_night,cover_image_url,status,address,wifi_network,wifi_password,cleaning_fee) VALUES ($1,$2,'Source listing','A source description for duplication','Le Robert','Martinique','France','Villa',120,'https://example.test/source.jpg','published','private address','private wifi','private password',35)`, [sourceId, userId])
    await db.query('INSERT INTO listing_amenities (listing_id,amenity) VALUES ($1,$2)', [sourceId, 'Wi-Fi'])
    const userToken = tokenFor(userId)
    const otherToken = tokenFor(otherUserId)
    const created = await request('/host/drafts', userToken, { method: 'POST', body: JSON.stringify({ sourceListingId: sourceId, copy: ['basics', 'description', 'pricing', 'photos', 'amenities'], payload: {} }) })
    assert.equal(created.status, 201)
    const draft = (await created.json()).draft
    assert.equal(draft.payload.title, 'Source listing (copie)')
    assert.equal(draft.payload.wifiPassword, undefined)
    const forbidden = await request(`/host/drafts/${draft.id}`, otherToken, { method: 'PATCH', body: JSON.stringify({ payload: { title: 'intrusion' }, step: 1 }) })
    assert.equal(forbidden.status, 404)
    const saved = await request(`/host/drafts/${draft.id}`, userToken, { method: 'PATCH', body: JSON.stringify({ payload: { title: 'Independent listing', location: 'Le Robert, France', price: 140, image: 'https://example.test/new.jpg', description: 'A sufficiently long independent description', category: 'Villa', cleaningFee: 35 }, step: 4 }) })
    assert.equal(saved.status, 200)
    const published = await request(`/host/drafts/${draft.id}/publish`, userToken, { method: 'POST' })
    assert.equal(published.status, 201)
    const listing = (await published.json()).listing
    assert.notEqual(listing.id, sourceId)
    assert.equal(listing.title, 'Independent listing')
    assert.equal((await db.query('SELECT title,address,wifi_password FROM listings WHERE id=$1', [sourceId])).rows[0].title, 'Source listing')
    assert.equal((await db.query('SELECT count(*)::int AS count FROM reservations WHERE listing_id=$1', [listing.id])).rows[0].count, 0)
    const secondPublish = await request(`/host/drafts/${draft.id}/publish`, userToken, { method: 'POST' })
    assert.equal(secondPublish.status, 404)
  } finally {
    server.close()
    await db.query('DELETE FROM listings WHERE host_id IN ($1,$2)', [userId, otherUserId])
    await db.query('DELETE FROM users WHERE id IN ($1,$2)', [userId, otherUserId])
    await db.end()
    await stopBackgroundTasksForTests()
  }
})
