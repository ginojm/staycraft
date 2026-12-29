import 'dotenv/config'
import { pathToFileURL } from 'node:url'
import { expectedMigrationNames, verifyMigrationHistory } from './migration-manifest.js'

const userIds = Array.from({ length: 12 }, (_, i) => `10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`)
const listingIds = Array.from({ length: 12 }, (_, i) => `20000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`)
const addonIds = Array.from({ length: 4 }, (_, i) => `30000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`)
const emails = ['camille','mathieu','louise','antoine','nina','elodie','theo','maelle','baptiste','sarah','manon','hugo'].map((name) => `seed-${name}@foyaltoloman.invalid`)

const initialPricingBases = Object.freeze({ lodging: true, addons: true, cleaning: false, linen: false, touristTax: false, deposit: false })

export function isInitialPricingPlatformSettings(row) {
  if (!row || row.id !== true || row.enabled !== false || row.commission_model !== 'traveler_only' ||
      Number(row.traveler_rate_bps) !== 0 || Number(row.host_rate_bps) !== 0 || row.traveler_min_cents !== null ||
      row.traveler_max_cents !== null || Number(row.vat_rate_bps) !== 0 || Number(row.legacy_service_fee_bps) !== 1200 ||
      row.updated_by !== null) return false
  const bases = row.commission_bases
  return bases && Object.keys(initialPricingBases).length === Object.keys(bases).length &&
    Object.entries(initialPricingBases).every(([key, value]) => bases[key] === value)
}

export async function initializeProduction(client, apply = false) {
  if (process.env.APP_ENV !== 'production') throw new Error('Production initialization requires APP_ENV=production')
  await client.query('BEGIN')
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['staycraft:production-init'])
    const identity = await client.query(`SELECT current_database() AS database_name,
      shobj_description(oid, 'pg_database') AS database_comment
      FROM pg_database WHERE datname=current_database()`)
    if (!process.env.PRODUCTION_DATABASE_NAME || identity.rows[0].database_name !== process.env.PRODUCTION_DATABASE_NAME ||
        identity.rows[0].database_comment !== 'staycraft:production-initialization-allowed') {
      throw new Error('Production database identity marker missing or mismatched')
    }
    const migrations = await client.query('SELECT name FROM schema_migrations ORDER BY applied_at, name')
    verifyMigrationHistory(migrations.rows, expectedMigrationNames(), { complete: true })
    const schema = await client.query(`SELECT
      to_regclass('users') IS NOT NULL AS users,
      to_regclass('listings') IS NOT NULL AS listings,
      to_regclass('calendar_connections') IS NOT NULL AS channel_manager,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='listings' AND column_name='calendar_timezone') AS calendar_timezone,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
        AND table_name='scheduled_messages' AND column_name='send_time'
        AND data_type='time without time zone' AND is_nullable='YES' AND column_default IS NULL) AS scheduled_send_time,
      to_regclass('pricing_platform_settings') IS NOT NULL AS pricing_platform_settings`)
    if (Object.values(schema.rows[0]).some((valid) => !valid)) throw new Error('Production schema incompatible with applied migrations')
    await client.query('CREATE TABLE IF NOT EXISTS production_initialization (id boolean PRIMARY KEY DEFAULT true CHECK (id), initialized_at timestamptz NOT NULL DEFAULT now())')
    const marked = await client.query('SELECT 1 FROM production_initialization WHERE id=true')
    const users = await client.query('SELECT id::text,email,role,password_hash,email_verified_at FROM users ORDER BY id FOR UPDATE')
    const listings = await client.query('SELECT id::text,host_id::text,status FROM listings ORDER BY id FOR UPDATE')
    if (marked.rowCount) {
      if (users.rowCount || listings.rowCount) throw new Error('Initialized production contains unexpected demo records')
      await client.query(apply ? 'COMMIT' : 'ROLLBACK')
      return { alreadyInitialized: true, simulated: !apply }
    }
    if (users.rowCount !== 12 || listings.rowCount !== 12 ||
      users.rows.some((row, i) => row.id !== userIds[i] || row.email !== emails[i] || row.role !== (i < 3 ? 'host' : 'user') || row.password_hash !== null || row.email_verified_at !== null) ||
      listings.rows.some((row, i) => row.id !== listingIds[i] || row.host_id !== userIds[i] || row.status !== (i < 3 ? 'draft' : 'archived'))) {
      throw new Error('Unexpected users or listings: refusing production cleanup')
    }
    const pricingSettings = await client.query(`SELECT id, enabled, commission_model, traveler_rate_bps, host_rate_bps,
      traveler_min_cents, traveler_max_cents, vat_rate_bps, commission_bases, legacy_service_fee_bps, updated_by
      FROM pricing_platform_settings WHERE id=true`)
    if (pricingSettings.rowCount !== 1 || !isInitialPricingPlatformSettings(pricingSettings.rows[0])) {
      throw new Error('Unexpected pricing platform configuration: refusing production cleanup')
    }
    const invoiceSequence = await client.query('SELECT id,next_value FROM billing_invoice_sequences ORDER BY id')
    if (invoiceSequence.rowCount !== 1 || invoiceSequence.rows[0].id !== true || Number(invoiceSequence.rows[0].next_value) !== 1) {
      throw new Error('Unexpected billing invoice sequence: refusing production cleanup')
    }
    const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename NOT IN ('schema_migrations','production_initialization','scheduled_message_runs','scheduled_message_worker_state','users','listings','listing_amenities','booking_addons','pricing_platform_settings','billing_invoice_sequences')")
    for (const { tablename } of tables.rows) {
      const { rows } = await client.query(`SELECT count(*)::int AS count FROM "${tablename.replaceAll('"', '""')}"`)
      if (rows[0].count !== 0) throw new Error(`Unexpected business data in ${tablename}: refusing production cleanup`)
    }
    const amenities = await client.query('SELECT count(*)::int AS count FROM listing_amenities WHERE listing_id <> ALL($1::uuid[])', [listingIds])
    if (amenities.rows[0].count) throw new Error('Unexpected amenities')
    const addons = await client.query('SELECT id::text,active FROM booking_addons WHERE id=ANY($1::uuid[])', [addonIds])
    if (addons.rowCount !== 4 || addons.rows.some((row) => row.active)) throw new Error('Unexpected legacy addon state')
    if (apply) {
      await client.query('DELETE FROM listing_amenities WHERE listing_id=ANY($1::uuid[])', [listingIds])
      await client.query('DELETE FROM listings WHERE id=ANY($1::uuid[])', [listingIds])
      await client.query('DELETE FROM users WHERE id=ANY($1::uuid[])', [userIds])
      await client.query('DELETE FROM booking_addons WHERE id=ANY($1::uuid[])', [addonIds])
      await client.query('INSERT INTO production_initialization (id) VALUES (true)')
      const post = await client.query('SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM listings) AS listings, (SELECT count(*) FROM listing_amenities) AS amenities')
      if (Object.values(post.rows[0]).some((count) => Number(count) !== 0)) throw new Error('Post-initialization validation failed')
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK')
    return { simulated: !apply, removedUsers: userIds.length, removedListings: listingIds.length, removedLegacyAddons: addonIds.length }
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pool } = await import('./db.js')
  const client = await pool.connect()
  try { console.log(await initializeProduction(client, process.argv.includes('--apply'))) }
  catch (error) { console.error('Production initialization refused:', error.message); process.exitCode = 1 }
  finally { client.release(); await pool.end() }
}
