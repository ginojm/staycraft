import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import pg from 'pg'
import { expectedMigrationNames } from './migration-manifest.js'

const counts = async (client) => {
  const { rows } = await client.query(`SELECT
    (SELECT count(*)::int FROM users) AS users,
    (SELECT count(*)::int FROM listings) AS listings,
    (SELECT count(*)::int FROM reservations) AS reservations,
    (SELECT count(*)::int FROM payment_transactions) AS payments`)
  return rows[0]
}

test('migration 023 upgrades existing staging and initialized production as database owner', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  await admin.connect()
  const created = []
  try {
    const files = expectedMigrationNames()
    assert.equal(files[22], '023_channel_manager.sql', 'migration 023 must keep its historical position')
    for (const environment of ['staging', 'production']) for (const baseCount of [22, 23]) {
      const suffix = randomUUID().replaceAll('-', '')
      const name = `staycraft_channel_${suffix}`
      const role = `staycraft_app_${suffix}`
      await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'temporary_test_only' NOSUPERUSER NOCREATEDB NOCREATEROLE`)
      await admin.query(`CREATE DATABASE "${name}" OWNER "${role}"`)
      created.push({ name, role })
      const url = new URL(process.env.TEST_DATABASE_URL)
      url.pathname = `/${name}`
      url.username = role
      url.password = 'temporary_test_only'
      const client = new pg.Client({ connectionString: url.href })
      await client.connect()
      let before
      try {
        const privilege = await client.query('SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user')
        assert.deepEqual(privilege.rows[0], { rolsuper: false, rolcreatedb: false, rolcreaterole: false })
        await client.query('CREATE TABLE schema_migrations (name text primary key, applied_at timestamptz not null default now())')
        for (const file of files.slice(0, baseCount)) {
          await client.query('BEGIN')
          try {
            await client.query(await readFile(new URL(`./migrations/${file}`, import.meta.url), 'utf8'))
            await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file])
            await client.query('COMMIT')
          } catch (error) { await client.query('ROLLBACK'); throw error }
        }
        assert.equal((await client.query('SELECT count(*)::int AS n FROM schema_migrations')).rows[0].n, baseCount)
        assert.equal((await client.query("SELECT count(*)::int AS n FROM pg_extension WHERE extname='btree_gist'")).rows[0].n, 1)
        if (environment === 'production') {
          await client.query('DELETE FROM listing_amenities')
          await client.query('DELETE FROM listings')
          await client.query('DELETE FROM users')
          await client.query('CREATE TABLE production_initialization (id boolean PRIMARY KEY DEFAULT true CHECK (id), initialized_at timestamptz NOT NULL DEFAULT now())')
          await client.query('INSERT INTO production_initialization (id) VALUES (true)')
          const host = randomUUID(); const guest = randomUUID(); const listing = randomUUID()
          await client.query('INSERT INTO users (id, full_name, email) VALUES ($1, $2, $3), ($4, $5, $6)', [host, 'Real Host', `${host}@example.invalid`, guest, 'Real Guest', `${guest}@example.invalid`])
          await client.query(`INSERT INTO listings (id, host_id, title, description, city, category, price_per_night, cover_image_url)
            VALUES ($1, $2, 'Real Listing', 'Real business listing', 'Paris', 'apartment', 100, 'https://example.invalid/photo')`, [listing, host])
          const reservation = randomUUID()
          await client.query(`INSERT INTO reservations (id, listing_id, guest_id, check_in, check_out, guests, price_per_night, total_amount, status)
            VALUES ($1, $2, $3, '2035-02-01', '2035-02-03', 1, 100, 200, 'confirmed')`, [reservation, listing, guest])
          await client.query(`INSERT INTO payment_transactions (reservation_id, amount, provider, provider_payment_id, idempotency_key, status)
            VALUES ($1, 200, 'stripe', 'cs_test_existing', 'existing-test', 'paid')`, [reservation])
        } else {
          await client.query(`INSERT INTO reservations (listing_id, guest_id, check_in, check_out, guests, price_per_night, total_amount, status)
            VALUES ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '2035-02-01', '2035-02-03', 1, 100, 200, 'confirmed')`)
        }
        before = await counts(client)
      } finally { await client.end() }
      const env = { ...process.env, APP_ENV: environment, DATABASE_URL: url.href, DOTENV_CONFIG_PATH: '__no_local_env__' }
      for (let attempt = 0; attempt < 2; attempt++) {
        const migrated = spawnSync(process.execPath, ['server/migrate.js'], { cwd: process.cwd(), env, encoding: 'utf8' })
        assert.equal(migrated.status, 0, migrated.stderr)
      }
      const check = new pg.Client({ connectionString: url.href })
      await check.connect()
      try {
        assert.deepEqual(await counts(check), before)
        assert.deepEqual((await check.query('SELECT name FROM schema_migrations ORDER BY applied_at, name')).rows.map((row) => row.name), files)
        assert.equal((await check.query("SELECT to_regclass('public.calendar_connections') AS name")).rows[0].name, 'calendar_connections')
        if (environment === 'production') assert.equal((await check.query('SELECT count(*)::int AS n FROM production_initialization WHERE id=true')).rows[0].n, 1)
      } finally { await check.end() }
    }
  } finally {
    for (const { name, role } of created.reverse()) {
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`)
      await admin.query(`DROP ROLE IF EXISTS "${role}"`)
    }
    await admin.end()
  }
})
