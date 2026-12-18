import 'dotenv/config'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pool } from './db.js'
import { expectedMigrationNames, verifyMigrationHistory } from './migration-manifest.js'

const migrationsDirectory = join(dirname(fileURLToPath(import.meta.url)), 'migrations')
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
const maxDatabaseAttempts = 12
const migrationNames = expectedMigrationNames()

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
    const applied = await migrationClient.query('SELECT name FROM schema_migrations ORDER BY applied_at, name')
    const appliedCount = verifyMigrationHistory(applied.rows, migrationNames)
    for (let index = 0; index < migrationNames.length; index += 1) {
    const migrationName = migrationNames[index]
    if (index < appliedCount) { console.log(`Migration ${migrationName} is already applied`); continue }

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
  console.error('Database migration failed:', { code: error.code ?? 'migration_error', message: error.message })
  process.exitCode = 1
} finally {
  await pool.end()
}
