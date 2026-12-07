import 'dotenv/config'
import { pool } from './db.js'

const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase()
if (!email || process.env.BOOTSTRAP_ADMIN_CONFIRM !== 'PROMOTE_TO_ADMIN') {
  throw new Error('Set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_CONFIRM=PROMOTE_TO_ADMIN for a one-time promotion.')
}

const client = await pool.connect()
try {
  await client.query('BEGIN')
  const existing = await client.query("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1")
  if (existing.rowCount) throw new Error('An admin already exists; refusing bootstrap promotion.')
  const user = await client.query(
    `UPDATE users SET role = 'admin', updated_at = now()
     WHERE lower(email) = $1 AND is_active AND email_verified_at IS NOT NULL
     RETURNING id, email`,
    [email],
  )
  if (!user.rowCount) throw new Error('Target account must exist, be active, and have a verified email.')
  await client.query('COMMIT')
  console.log(`Promoted verified account ${user.rows[0].email} to admin.`)
} catch (error) {
  await client.query('ROLLBACK')
  console.error(error.message)
  process.exitCode = 1
} finally {
  client.release()
  await pool.end()
}
