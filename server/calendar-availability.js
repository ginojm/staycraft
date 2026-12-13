import { calendarSync } from './config.js'

export const dateOnly = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)

// Every writer that can change occupancy must hold this listing row lock first.
export async function lockListing(client, listingId) {
  const result = await client.query('SELECT id FROM listings WHERE id = $1 FOR UPDATE', [listingId])
  if (!result.rowCount) throw new Error('Listing not found')
}

export async function occupancy(client, listingId, checkIn, checkOut, { ignoreReservationId = null } = {}) {
  const { rows } = await client.query(`
    SELECT 'reservation' AS source, id, check_in, check_out FROM reservations
      WHERE listing_id = $1 AND status IN ('pending', 'confirmed')
        AND (expires_at IS NULL OR expires_at > now())
        AND ($4::uuid IS NULL OR id <> $4::uuid)
        AND check_in < $3::date AND check_out > $2::date
    UNION ALL
    SELECT 'external', e.id, e.check_in, e.check_out FROM calendar_external_events e
      JOIN calendar_connections c ON c.id = e.connection_id
      WHERE c.listing_id = $1 AND c.enabled AND e.active
        AND e.check_in < $3::date AND e.check_out > $2::date
    UNION ALL
    SELECT kind, id, check_in, check_out FROM calendar_manual_blocks
      WHERE listing_id = $1 AND check_in < $3::date AND check_out > $2::date
  `, [listingId, checkIn, checkOut, ignoreReservationId])
  return rows
}

export async function isStale(client, listingId) {
  const { rowCount } = await client.query(`
    SELECT 1 FROM calendar_connections WHERE listing_id = $1 AND enabled
      AND (last_success_at IS NULL OR last_success_at < now() - ($2::integer * interval '1 minute'))
    LIMIT 1`, [listingId, calendarSync.staleAfterMinutes])
  return rowCount > 0
}

export async function availability(client, listingId, checkIn, checkOut, options = {}) {
  if (await isStale(client, listingId)) return { available: false, reason: 'stale', occupied: [] }
  const occupied = await occupancy(client, listingId, checkIn, checkOut, options)
  return { available: occupied.length === 0, reason: occupied.length ? 'occupied' : null, occupied }
}

export async function blockedPeriods(client, listingId) {
  const { rows } = await client.query(`
    SELECT 'reservation' AS source, id, check_in, check_out, NULL::text AS platform FROM reservations
      WHERE listing_id = $1 AND status IN ('pending', 'confirmed')
        AND (expires_at IS NULL OR expires_at > now()) AND check_out >= CURRENT_DATE
    UNION ALL
    SELECT 'external', e.id, e.check_in, e.check_out, c.platform FROM calendar_external_events e
      JOIN calendar_connections c ON c.id = e.connection_id
      WHERE c.listing_id = $1 AND c.enabled AND e.active AND e.check_out >= CURRENT_DATE
    UNION ALL
    SELECT b.kind, b.id, b.check_in, b.check_out, NULL::text FROM calendar_manual_blocks b
      WHERE b.listing_id = $1 AND b.check_out >= CURRENT_DATE
    ORDER BY check_in`, [listingId])
  return rows.map((row) => ({ id: row.id, source: row.source, platform: row.platform, checkIn: dateOnly(row.check_in), checkOut: dateOnly(row.check_out) }))
}
