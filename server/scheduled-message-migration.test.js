import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import pg from 'pg'

test('migration 026 preserves messages and only reclassifies scheduled deliveries', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const admin = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL })
  const database = `staycraft_messages_${randomUUID().replaceAll('-', '')}`
  await admin.connect()
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
    const url = new URL(process.env.TEST_DATABASE_URL)
    url.pathname = `/${database}`
    const client = new pg.Client({ connectionString: url.href })
    try {
      await client.connect()
      await client.query('CREATE TABLE messages (id uuid PRIMARY KEY, body text NOT NULL, is_system boolean NOT NULL)')
      await client.query('CREATE TABLE scheduled_message_deliveries (message_id uuid REFERENCES messages(id))')
      const scheduledId = randomUUID()
      const confirmationId = randomUUID()
      const ordinaryId = randomUUID()
      await client.query('INSERT INTO messages (id, body, is_system) VALUES ($1,$2,true),($3,$4,true),($5,$6,false)',
        [scheduledId, 'Message programmé', confirmationId, 'Réservation confirmée', ordinaryId, 'Message personnel'])
      await client.query('INSERT INTO scheduled_message_deliveries (message_id) VALUES ($1)', [scheduledId])
      const sql = await readFile(new URL('./migrations/026_scheduled_messages_are_not_system.sql', import.meta.url), 'utf8')
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await client.query(sql)
        const { rows } = await client.query('SELECT id::text, body, is_system FROM messages ORDER BY id')
        assert.deepEqual(rows, [
          { id: scheduledId, body: 'Message programmé', is_system: false },
          { id: confirmationId, body: 'Réservation confirmée', is_system: true },
          { id: ordinaryId, body: 'Message personnel', is_system: false },
        ].sort((a, b) => a.id.localeCompare(b.id)))
      }
    } finally { await client.end() }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
    await admin.end()
  }
})
