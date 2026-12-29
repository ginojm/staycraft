import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import pg from 'pg'
import { expectedMigrationNames } from './migration-manifest.js'
import { initializeProduction, isInitialPricingPlatformSettings } from './production-init.js'

test('production initialization is isolated, conservative and idempotent', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const dbName = `staycraft_test_${randomUUID().replaceAll('-', '')}`
  const roleName = `staycraft_app_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  try {
    await admin.query(`CREATE ROLE "${roleName}" LOGIN PASSWORD 'temporary_test_only' NOSUPERUSER NOCREATEDB NOCREATEROLE`)
    await admin.query(`CREATE DATABASE "${dbName}" OWNER "${roleName}"`)
    const url = new URL(process.env.TEST_DATABASE_URL)
    url.pathname = `/${dbName}`
    url.username = roleName
    url.password = 'temporary_test_only'
    const env = { ...process.env, APP_ENV: 'production', DATABASE_URL: url.href, PRODUCTION_DATABASE_NAME: dbName, STRIPE_MODE: 'disabled', ENABLE_STRIPE_PAYMENTS: 'false', ENABLE_PAYOUTS: 'false', ENABLE_SCHEDULED_MESSAGES: 'false', SMTP_HOST: 'smtp.example.invalid', SMTP_TLS_MODE: 'starttls', SMTP_USER: 'test', SMTP_PASSWORD: 'test_only', SMTP_FROM: 'StayCraft <test@example.invalid>', JWT_SECRET: 'test_only_long_random_placeholder_1234567890', API_PORT: '0' }
    const migration = spawnSync(process.execPath, ['server/migrate.js'], { cwd: process.cwd(), env, encoding: 'utf8' })
    assert.equal(migration.status, 0, migration.stderr)
    const db = new pg.Client({ connectionString: url.href })
    await db.connect()
    try {
      const lastMigration = expectedMigrationNames().at(-1)
      const previous = process.env.APP_ENV
      const previousDbName = process.env.PRODUCTION_DATABASE_NAME
      try {
        process.env.APP_ENV = 'staging'
        await assert.rejects(initializeProduction(db, true), /APP_ENV=production/)
        assert.equal((await db.query('SELECT count(*)::int AS count FROM users')).rows[0].count, 12)
        process.env.APP_ENV = 'production'
        process.env.PRODUCTION_DATABASE_NAME = dbName
        const seedState = await db.query('SELECT u.id::text AS user_id,u.role,l.id::text AS listing_id,l.status FROM users u JOIN listings l ON l.host_id=u.id ORDER BY u.id')
        assert.deepEqual(seedState.rows.map(({ user_id, role, listing_id, status }) => ({ user_id, role, listing_id, status })), Array.from({ length: 12 }, (_, i) => ({ user_id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, role: i < 3 ? 'host' : 'user', listing_id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, status: i < 3 ? 'draft' : 'archived' })))
        assert.deepEqual((await db.query('SELECT id,next_value FROM billing_invoice_sequences')).rows, [{ id: true, next_value: '1' }])
        await assert.rejects(initializeProduction(db, true), /identity marker/)
        await db.query(`COMMENT ON DATABASE "${dbName}" IS 'staycraft:production-initialization-allowed'`)
        await db.query('DELETE FROM schema_migrations WHERE name=$1', [lastMigration])
        await assert.rejects(initializeProduction(db, true), { message: `Missing applied migration: ${lastMigration}` })
        await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [lastMigration])
        await db.query("INSERT INTO schema_migrations (name) VALUES ('999_unknown.sql')")
        await assert.rejects(initializeProduction(db, true), { message: 'Unknown applied migration: 999_unknown.sql' })
        await db.query("DELETE FROM schema_migrations WHERE name='999_unknown.sql'")
        await db.query('ALTER TABLE scheduled_messages DROP COLUMN send_time')
        await assert.rejects(initializeProduction(db, true), /Production schema incompatible/)
        await db.query('ALTER TABLE scheduled_messages ADD COLUMN send_time time')
        const initialPricing = (await db.query('SELECT * FROM pricing_platform_settings WHERE id=true')).rows[0]
        assert.equal(isInitialPricingPlatformSettings(initialPricing), true)
        assert.equal((await initializeProduction(db)).simulated, true)
        await db.query('UPDATE billing_invoice_sequences SET next_value=2 WHERE id=true')
        await assert.rejects(initializeProduction(db), /Unexpected billing invoice sequence/)
        await db.query('UPDATE billing_invoice_sequences SET next_value=1 WHERE id=true')
        await db.query('UPDATE pricing_platform_settings SET enabled=true')
        await assert.rejects(initializeProduction(db), /Unexpected pricing platform configuration/)
        await db.query('UPDATE pricing_platform_settings SET enabled=false, commission_model=$1, traveler_rate_bps=0, host_rate_bps=0, traveler_min_cents=NULL, traveler_max_cents=NULL, vat_rate_bps=0, legacy_service_fee_bps=1200, commission_bases=$2::jsonb, updated_by=NULL', ['traveler_only', JSON.stringify({ lodging: true, addons: true, cleaning: false, linen: false, touristTax: false, deposit: false })])
        const beforeBoot = spawnSync(process.execPath, ['server/index.js'], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 20000 })
        assert.equal(beforeBoot.status, 1, JSON.stringify({ error: beforeBoot.error?.message, signal: beforeBoot.signal, stdout: beforeBoot.stdout, stderr: beforeBoot.stderr }))
        assert.match(beforeBoot.stderr, /initialization is required/)
        const privilege = await db.query('SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user')
        assert.deepEqual(privilege.rows[0], { rolsuper: false, rolcreatedb: false, rolcreaterole: false })
        assert.equal((await db.query("SELECT count(*)::int AS count FROM pg_extension WHERE extname='btree_gist'")).rows[0].count, 1)
        const before = await db.query('SELECT count(*)::int AS count FROM users')
        assert.equal(before.rows[0].count, 12)
        assert.equal((await initializeProduction(db)).simulated, true)
        assert.equal((await db.query('SELECT count(*)::int AS count FROM users')).rows[0].count, 12)
        await db.query("INSERT INTO notifications (user_id, kind, payload) VALUES ('10000000-0000-4000-8000-000000000001', 'test', '{}'::jsonb)")
        await assert.rejects(initializeProduction(db, true), /Unexpected business data/)
        await db.query('DELETE FROM notifications')
        assert.equal((await initializeProduction(db, true)).removedUsers, 12)
        assert.equal((await initializeProduction(db, true)).alreadyInitialized, true)
        assert.equal((await db.query('SELECT count(*)::int AS count FROM users')).rows[0].count, 0)
        assert.equal((await db.query('SELECT count(*)::int AS count FROM listings')).rows[0].count, 0)
        const server = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
        try {
          let startupError = ''
          server.stderr.on('data', (chunk) => { startupError += chunk.toString() })
          let bootTimer
          const started = await Promise.race([
            new Promise((resolve, reject) => {
              server.stdout.on('data', (chunk) => { if (chunk.toString().includes('listening on')) resolve(true) })
              server.once('exit', (code) => reject(new Error(`Production server exited: ${code}: ${startupError}`)))
            }),
            new Promise((_, reject) => { bootTimer = setTimeout(() => reject(new Error(`Production startup timed out: ${startupError}`)), 20000) }),
          ]).finally(() => clearTimeout(bootTimer))
          assert.equal(started, true)
        } finally { server.kill(); await once(server, 'exit') }
      } finally {
        if (previous === undefined) delete process.env.APP_ENV; else process.env.APP_ENV = previous
        if (previousDbName === undefined) delete process.env.PRODUCTION_DATABASE_NAME; else process.env.PRODUCTION_DATABASE_NAME = previousDbName
      }
    } finally { await db.end() }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`)
    await admin.query(`DROP ROLE IF EXISTS "${roleName}"`)
    await admin.end()
  }
})
