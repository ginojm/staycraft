import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import jwt from 'jsonwebtoken'

test('tax profiles are owner-isolated and validated commune/classification defaults enter the booking quote', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const database = `staycraft_tax_${randomUUID().replaceAll('-', '')}`
  let pool, api, stop
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${database}`
    const env = { ...process.env, DATABASE_URL: url.href, DOTENV_CONFIG_PATH: '__no_local_env__', APP_ENV: 'staging', STRIPE_MODE: 'disabled', ENABLE_STRIPE_PAYMENTS: 'false', ENABLE_PAYOUTS: 'false', ENABLE_SCHEDULED_MESSAGES: 'false', ENABLE_CALENDAR_SYNC: 'false', NODE_ENV: 'test', STAYCRAFT_TEST_NO_LISTEN: '1', JWT_SECRET: 'tax_integration_isolated_secret_placeholder_1234567890' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr || migration.stdout)
    Object.assign(process.env, env)
    const application = await import('./index.js')
    pool = (await import('./db.js')).pool; stop = application.stopBackgroundTasksForTests
    api = application.app.listen(0)
    const owner = randomUUID(), stranger = randomUUID(), superhost = randomUUID(), listing = randomUUID()
    for (const [id, role] of [[owner, 'user'], [stranger, 'user'], [superhost, 'superhost']]) await pool.query('INSERT INTO users (id,full_name,email,role,email_verified_at) VALUES ($1,$2,$3,$4,now())', [id, 'Tax Test', `${id}@example.test`, role])
    await pool.query(`INSERT INTO listings (id,host_id,title,description,city,region,country,category,price_per_night,cover_image_url,status,cleaning_fee) VALUES ($1,$2,'Tax test','Isolated tax listing','Fort-de-France','Martinique','France','Villa',100,'https://example.test/tax.jpg','published',60)`, [listing, owner])
    const request = (path, user, method = 'GET', body) => fetch(`http://127.0.0.1:${api.address().port}/api${path}`, { method, headers: { authorization: `Bearer ${jwt.sign({}, env.JWT_SECRET, { subject: user, issuer: 'foyaltoloman-api' })}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const profile = { commune: 'Fort-de-France', codeInsee: '', classification: '3', enabled: true }
    assert.equal((await request(`/listings/${listing}/pricing/taxes`, stranger, 'PATCH', profile)).status, 404)
    assert.equal((await request(`/listings/${listing}/pricing/taxes`, owner, 'PATCH', profile)).status, 200)
    const quoteInput = { listingId: listing, checkIn: '2030-01-10', checkOut: '2030-01-14', guests: 2, taxableGuests: 2 }
    assert.equal((await request('/pricing/quote', owner, 'POST', quoteInput)).status, 422)
    const rule = { countryCode: 'FR', commune: 'Fort-de-France', beneficiary: 'Test only', accommodationCategory: 'meuble', stars: 3, unclassified: false, amountCentsPerPersonNight: 200, validFrom: '2030-01-01', sourceUrl: 'https://example.test/isolated-test-only', status: 'draft' }
    assert.equal((await request('/admin/pricing/tax-rules', owner, 'POST', rule)).status, 403)
    const created = await request('/admin/pricing/tax-rules', superhost, 'POST', rule)
    assert.equal(created.status, 201)
    const { taxRule } = await created.json()
    assert.equal((await request(`/admin/pricing/tax-rules/${taxRule.id}`, superhost, 'PATCH', { status: 'validated' })).status, 200)
    assert.equal((await request(`/admin/pricing/tax-rules/${taxRule.id}`, superhost, 'PATCH', { amountCentsPerPersonNight: 999 })).status, 409)
    const response = await request('/pricing/quote', owner, 'POST', quoteInput)
    assert.equal(response.status, 200)
    const quote = await response.json()
    assert.equal(quote.totals.travelerTotalCents, 52400)
    assert.equal(quote.input.taxBreakdown.length, 4)
    const exempt = await (await request('/pricing/quote', owner, 'POST', { ...quoteInput, taxableGuests: 1 })).json()
    assert.equal(exempt.totals.touristTaxCents, 800)
    const persisted = await (await request(`/listings/${listing}/pricing/taxes`, owner)).json()
    assert.equal(persisted.profile.stars, 3)
    assert.equal(persisted.profile.commune, 'Fort-de-France')
  } finally {
    if (api) await new Promise((resolve) => api.close(resolve))
    if (stop) await stop()
    if (pool) await pool.end()
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.end()
  }
})
