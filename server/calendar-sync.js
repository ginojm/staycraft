import { pool } from './db.js'
import { calendarSync } from './config.js'
import { decryptUrl, fetchCalendar, parseCalendar } from './calendar-ical.js'
import { lockListing } from './calendar-availability.js'

const safeCode = (error) => error.status === 429 ? 'rate_limited' : error.status >= 500 ? 'remote_unavailable' : error.message?.includes('timed out') ? 'timeout' : 'sync_failed'

async function recordConflicts(client, listingId, event) {
  const { rows } = await client.query(`
    WITH candidates AS (
      SELECT 'reservation'::text AS other_type, id AS other_id FROM reservations
        WHERE listing_id = $1 AND status IN ('pending', 'confirmed')
          AND check_in < $4::date AND check_out > $3::date
      UNION ALL
      SELECT 'manual', id FROM calendar_manual_blocks
        WHERE listing_id = $1 AND check_in < $4::date AND check_out > $3::date
      UNION ALL
      SELECT 'external', e.id FROM calendar_external_events e
        JOIN calendar_connections c ON c.id = e.connection_id
        WHERE c.listing_id = $1 AND c.enabled AND e.active AND e.id <> $2
          AND e.check_in < $4::date AND e.check_out > $3::date
    )
    INSERT INTO calendar_conflicts (listing_id, source_type, source_id, other_type, other_id, classification)
    SELECT $1, 'external', $2, other_type, other_id,
      CASE WHEN other_type = 'manual' THEN 'direct_overlap' ELSE 'possible_mirror' END FROM candidates
    ON CONFLICT (source_type, source_id, other_type, other_id) DO UPDATE
      SET status = 'open', resolution_note = NULL, resolved_by = NULL, updated_at = now()
      WHERE calendar_conflicts.status = 'resolved' AND calendar_conflicts.resolution_note = 'Source no longer active'
    RETURNING id`, [listingId, event.id, event.check_in, event.check_out])
  if (rows.length) {
    await client.query(`INSERT INTO calendar_conflict_actions (conflict_id, action, note)
      SELECT unnest($1::uuid[]), 'created', 'Detected during calendar import'`, [rows.map((row) => row.id)])
    await client.query(`
      INSERT INTO notifications (user_id, kind, payload)
      SELECT recipient.id, 'calendar_conflict', jsonb_build_object('listingId', $1::uuid, 'calendarConflictIds', $2::uuid[])
      FROM listings l JOIN users recipient ON (recipient.id = l.host_id OR recipient.role = 'admin')
      WHERE l.id = $1 AND recipient.is_active AND recipient.email_verified_at IS NOT NULL`, [listingId, rows.map((row) => row.id)])
  }
}

function retryDelay(error, failureCount) {
  const retryAfter = error.retryAfter
  if (retryAfter) {
    const seconds = Number(retryAfter)
    const milliseconds = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()
    if (Number.isFinite(milliseconds) && milliseconds > 0) return Math.min(milliseconds, 86_400_000)
  }
  return Math.min(86_400_000, calendarSync.intervalMinutes * 60_000 * 2 ** Math.min(failureCount, calendarSync.maxRetries)) + Math.floor(Math.random() * 30_000)
}

export async function syncCalendarConnection(connectionId, { db = pool, fetch = fetchCalendar } = {}) {
  const client = await db.connect()
  let connection
  try {
    await client.query('BEGIN')
    const unlocked = await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [`calendar:${connectionId}`])
    if (!unlocked.rows[0].acquired) { await client.query('ROLLBACK'); return { busy: true } }
    const initial = await client.query('SELECT listing_id FROM calendar_connections WHERE id = $1', [connectionId])
    if (!initial.rowCount) throw new Error('Calendar connection not found')
    await lockListing(client, initial.rows[0].listing_id)
    const result = await client.query('SELECT c.*, l.calendar_timezone FROM calendar_connections c JOIN listings l ON l.id = c.listing_id WHERE c.id = $1 FOR UPDATE OF c', [connectionId])
    connection = result.rows[0]
    if (!connection.enabled) { await client.query('ROLLBACK'); return { disabled: true } }
    await client.query("UPDATE calendar_connections SET status = 'syncing', last_attempt_at = now() WHERE id = $1", [connectionId])
    const downloaded = await fetch(decryptUrl(connection.encrypted_url), { etag: connection.etag, lastModified: connection.last_modified })
    let count = null
    if (!downloaded.unchanged) {
      const today = new Date().toISOString().slice(0, 10)
      const horizon = new Date(Date.now() + calendarSync.lookaheadDays * 86_400_000).toISOString().slice(0, 10)
      const events = parseCalendar(downloaded.body, connection.calendar_timezone)
        .filter((event) => event.cancelled || (event.checkOut > today && event.checkIn <= horizon))
      count = events.filter((event) => !event.cancelled).length
      await client.query('UPDATE calendar_external_events SET active = false, updated_at = now() WHERE connection_id = $1 AND active', [connectionId])
      for (const event of events) {
        if (event.cancelled && !event.checkIn) continue
        const { rows } = await client.query(`
          INSERT INTO calendar_external_events (connection_id, uid, check_in, check_out, active)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (connection_id, uid) DO UPDATE SET
            check_in = EXCLUDED.check_in, check_out = EXCLUDED.check_out,
            active = EXCLUDED.active, last_seen_at = now(), updated_at = now()
          RETURNING id, check_in, check_out`, [connectionId, event.uid, event.checkIn, event.checkOut, !event.cancelled])
        if (!event.cancelled) await recordConflicts(client, connection.listing_id, rows[0])
      }
      await client.query(`WITH updated AS (
        UPDATE calendar_conflicts SET status = 'resolved', resolution_note = 'Source no longer active', updated_at = now()
        WHERE status = 'open' AND (
          (source_type = 'external' AND source_id IN (SELECT id FROM calendar_external_events WHERE connection_id = $1 AND NOT active))
          OR (other_type = 'external' AND other_id IN (SELECT id FROM calendar_external_events WHERE connection_id = $1 AND NOT active))
        )
        RETURNING id
      ) INSERT INTO calendar_conflict_actions (conflict_id, action, note)
        SELECT id, 'resolved', 'Source no longer active' FROM updated`, [connectionId])
    }
    await client.query(`UPDATE calendar_connections SET status = 'healthy', etag = COALESCE($2, etag), last_modified = COALESCE($3, last_modified),
      last_success_at = now(), next_sync_at = now() + ($4::integer * interval '1 minute'),
      failure_count = 0, last_error = NULL, updated_at = now() WHERE id = $1`,
    [connectionId, downloaded.etag || null, downloaded.lastModified || null, calendarSync.intervalMinutes])
    await client.query('INSERT INTO calendar_sync_logs (connection_id, outcome, event_count) VALUES ($1, $2, $3)', [connectionId, downloaded.unchanged ? 'unchanged' : 'success', count])
    await client.query('COMMIT')
    return { outcome: downloaded.unchanged ? 'unchanged' : 'success', eventCount: count }
  } catch (error) {
    await client.query('ROLLBACK')
    if (connection) {
      const delay = retryDelay(error, connection.failure_count + 1)
      await client.query(`UPDATE calendar_connections SET status = 'error', failure_count = failure_count + 1,
        last_error = $2, last_attempt_at = now(), next_sync_at = now() + ($3::bigint * interval '1 millisecond'), updated_at = now()
        WHERE id = $1`, [connectionId, safeCode(error), delay])
      await client.query('INSERT INTO calendar_sync_logs (connection_id, outcome, error_code) VALUES ($1, $2, $3)', [connectionId, 'error', safeCode(error)])
    }
    throw error
  } finally { client.release() }
}

export function startCalendarWorker() {
  if (!calendarSync.enabled) return null
  let running = false
  const tick = async () => {
    if (running) return
    running = true
    try {
      const { rows } = await pool.query(`SELECT id FROM calendar_connections WHERE enabled AND next_sync_at <= now()
        ORDER BY next_sync_at LIMIT $1`, [calendarSync.concurrency])
      await Promise.all(rows.map(({ id }) => syncCalendarConnection(id).catch((error) => {
        console.error('[Calendar] sync failed', { connectionId: id, errorCode: safeCode(error) })
      })))
    } catch (error) { console.error('[Calendar] worker failed', { code: error.code || 'worker_error' }) } finally { running = false }
  }
  const timer = setInterval(tick, 60_000)
  timer.unref()
  void tick()
  return timer
}
