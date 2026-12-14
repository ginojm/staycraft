import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pool } from './db.js'

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), 'migrations')
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
const maxDatabaseAttempts = 12
const migrationNames = [
  '001_initial_schema.sql',
  '002_google_auth.sql',
  '003_booking_addons.sql',
  '004_full_booking_addon_catalog.sql',
  '005_booking_addon_images.sql',
  '006_confirmation_email.sql',
  '007_airbnb_listings.sql',
  '008_airbnb_host_name.sql',
  '009_checkout_drafts.sql',
  '010_system_messages.sql',
  '011_reservation_message_participants.sql',
  '012_user_profiles.sql',
  '013_scheduled_messages.sql',
  '014_scheduled_message_listings.sql',
  '015_scheduled_attachments.sql',
  '016_listing_address.sql',
  '017_listing_wifi.sql',
  '018_listing_cleaning_fee.sql',
  '019_payouts.sql',
  '020_payout_status.sql',
  '021_user_roles.sql',
  '022_email_verification.sql',
  '023_channel_manager.sql',
  '024_scheduled_message_send_time.sql',
  '025_scheduled_message_immediate.sql',
]

async function waitForDatabase() {
  let lastError
  for (let attempt = 1; attempt <= maxDatabaseAttempts; attempt += 1) {
    try {
      await pool.query('SELECT 1')
      return
    } catch (error) {
      lastError = error
      if (attempt === maxDatabaseAttempts) break
      const delay = Math.min(5000, 500 * 2 ** (attempt - 1))
      console.warn(`PostgreSQL indisponible (tentative ${attempt}/${maxDatabaseAttempts}), nouvelle tentative dans ${delay} ms.`)
      await sleep(delay)
    }
  }
  throw lastError
}

try {
  await waitForDatabase()
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)

  // Keep the advisory lock on the same connection as the whole loop.
  const migrationClient = await pool.connect()
  try {
    await migrationClient.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', ['staycraft:migrations'])
    for (const migrationName of migrationNames) {
    const { rowCount } = await migrationClient.query('SELECT 1 FROM schema_migrations WHERE name = $1', [migrationName])
    if (rowCount) {
      console.log(`Migration ${migrationName} is already applied`)
      continue
    }

    const sql = await readFile(join(migrationsDirectory, migrationName), 'utf8')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(sql)
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [migrationName])
      await client.query('COMMIT')
      console.log(`Applied migration ${migrationName}`)
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    }
  } finally {
    await migrationClient.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', ['staycraft:migrations'])
    migrationClient.release()
  }
} catch (error) {
  console.error('Database migration failed:', error)
  process.exitCode = 1
} finally {
  await pool.end()
}
