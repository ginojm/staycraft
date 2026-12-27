import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('host listing visibility migration is restricted to seed fixtures', async () => {
  const sql = await readFile(new URL('./migrations/035_host_listings_hidden.sql', import.meta.url), 'utf8')
  assert.equal((sql.match(/seed-%@foyaltoloman\.invalid/g) || []).length, 2)
  assert.doesNotMatch(sql, /WHERE u\.role\s*=\s*'user'\s+AND\s+EXISTS/)
  assert.match(sql, /l\.status\s*=\s*'published'/)
})
