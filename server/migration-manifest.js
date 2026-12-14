import { readdirSync } from 'node:fs'

const migrationsDirectory = new URL('./migrations/', import.meta.url)

export function expectedMigrationNames() {
  const files = readdirSync(migrationsDirectory)
  const invalid = files.filter((name) => name.endsWith('.sql') && !/^\d{3}_[a-z0-9_]+\.sql$/.test(name))
  if (invalid.length) throw new Error(`Invalid migration filename: ${invalid.join(', ')}`)
  const names = files.filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort()
  if (!names.length) throw new Error('No bundled migrations found')
  for (let index = 0; index < names.length; index += 1) {
    const number = Number(names[index].slice(0, 3))
    if (number !== index + 1) throw new Error(`Missing or duplicate migration sequence at ${String(index + 1).padStart(3, '0')}: ${names[index]}`)
  }
  return names
}

export function verifyMigrationHistory(rows, expected = expectedMigrationNames(), { complete = false } = {}) {
  const names = rows.map((row) => row.name)
  const seen = new Set()
  for (const name of names) {
    if (seen.has(name)) throw new Error(`Duplicate applied migration: ${name}`)
    seen.add(name)
    if (!expected.includes(name)) throw new Error(`Unknown applied migration: ${name}`)
  }
  for (let index = 0; index < names.length; index += 1) {
    if (names[index] !== expected[index]) {
      const missing = expected[index]
      throw new Error(`Migration order mismatch: expected ${missing} before ${names[index]}`)
    }
  }
  if (complete && names.length !== expected.length) throw new Error(`Missing applied migration: ${expected[names.length]}`)
  return names.length
}
