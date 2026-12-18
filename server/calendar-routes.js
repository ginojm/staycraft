import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import rateLimit from 'express-rate-limit'
import { pool } from './db.js'
import { blockedPeriods, lockListing } from './calendar-availability.js'
import { encryptUrl, exportCalendar, fetchCalendar, hashToken, parseCalendar, validateCalendarUrl } from './calendar-ical.js'
import { syncCalendarConnection } from './calendar-sync.js'
import { calendarSync, privilegedRoles } from './config.js'

const uuid = z.uuid()
const connectionInput = z.object({
  listingId: uuid, platform: z.enum(['airbnb', 'booking', 'vrbo', 'custom']),
  name: z.string().trim().min(1).max(120), url: z.string().min(1).max(2048), enabled: z.boolean().default(true),
})
const connectionPatch = connectionInput.omit({ listingId: true }).partial()
const blockInput = z.object({ listingId: uuid, checkIn: z.iso.date(), checkOut: z.iso.date(), kind: z.enum(['manual', 'maintenance']), note: z.string().max(500).default('') })
  .refine((value) => value.checkOut > value.checkIn, { message: 'Date range invalid' })
const responseError = (res, error) => res.status(400).json({ error: error instanceof z.ZodError ? 'Données invalides.' : error.message })

async function ownsListing(userId, listingId) {
  const { rowCount } = await pool.query(`SELECT 1 FROM listings l JOIN users u ON u.id = $1
    WHERE l.id = $2 AND l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
      AND (l.host_id = u.id OR u.role = ANY($3::text[]))`, [userId, listingId, [...privilegedRoles]])
  return rowCount > 0
}

async function ownedConnection(userId, id) {
  const { rows } = await pool.query(`SELECT c.*, l.calendar_timezone FROM calendar_connections c
    JOIN listings l ON l.id = c.listing_id JOIN users u ON u.id = $1
    WHERE c.id = $2 AND l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
      AND (l.host_id = u.id OR u.role = ANY($3::text[]))`, [userId, id, [...privilegedRoles]])
  return rows[0]
}

export function registerCalendarRoutes(app, requireAuth, asyncRoute) {
  const outboundLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: 'draft-8', legacyHeaders: false })
  const tokenLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false })
  const exportLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 1200, standardHeaders: 'draft-8', legacyHeaders: false })
  const syncEnabled = (_req, res, next) => calendarSync.enabled ? next() : res.status(503).json({ error: 'Synchronisation iCal désactivée sur ce serveur.' })
  app.get('/api/channel', requireAuth, asyncRoute(async (req, res) => {
    const [connections, events, blocks, conflicts] = await Promise.all([
      pool.query(`SELECT c.id, c.listing_id, c.platform, c.name, c.enabled,
        CASE WHEN c.enabled AND (c.last_success_at IS NULL OR c.last_success_at < now() - ($2::integer * interval '1 minute')) THEN 'stale' ELSE c.status END AS status,
        c.last_attempt_at,
        c.last_success_at, c.next_sync_at, c.failure_count, c.last_error, c.created_at,
        (SELECT count(*)::integer FROM calendar_external_events e WHERE e.connection_id = c.id AND e.active) AS event_count
        FROM calendar_connections c JOIN listings l ON l.id = c.listing_id JOIN users u ON u.id = $1
        WHERE l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
        AND (l.host_id = u.id OR u.role = ANY($3::text[])) ORDER BY c.created_at DESC`, [req.userId, calendarSync.staleAfterMinutes, [...privilegedRoles]]),
      pool.query(`SELECT e.id, c.listing_id, c.platform, e.check_in, e.check_out, e.connection_id
        FROM calendar_external_events e JOIN calendar_connections c ON c.id = e.connection_id
        JOIN listings l ON l.id = c.listing_id JOIN users u ON u.id = $1
        WHERE e.active AND c.enabled AND l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
        AND (l.host_id = u.id OR u.role = ANY($2::text[]))`, [req.userId, [...privilegedRoles]]),
      pool.query(`SELECT b.id, b.listing_id, b.check_in, b.check_out, b.kind, b.note FROM calendar_manual_blocks b
        JOIN listings l ON l.id = b.listing_id JOIN users u ON u.id = $1
        WHERE l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
        AND (l.host_id = u.id OR u.role = ANY($2::text[]))`, [req.userId, [...privilegedRoles]]),
      pool.query(`SELECT cf.id, cf.listing_id, cf.source_type, cf.source_id, cf.other_type, cf.other_id,
        cf.status, cf.classification, cf.resolution_note, cf.created_at FROM calendar_conflicts cf
        JOIN listings l ON l.id = cf.listing_id JOIN users u ON u.id = $1
        WHERE l.status <> 'archived' AND u.is_active AND u.email_verified_at IS NOT NULL
        AND (l.host_id = u.id OR u.role = ANY($2::text[])) ORDER BY cf.created_at DESC LIMIT 500`, [req.userId, [...privilegedRoles]]),
    ])
    res.json({ capabilities: { syncEnabled: calendarSync.enabled }, connections: connections.rows, events: events.rows, blocks: blocks.rows, conflicts: conflicts.rows })
  }))

  app.post('/api/channel/connections/test', requireAuth, syncEnabled, outboundLimiter, asyncRoute(async (req, res) => {
    const result = z.object({ listingId: uuid, url: z.string().max(2048) }).safeParse(req.body)
    if (!result.success) return responseError(res, result.error)
    if (!await ownsListing(req.userId, result.data.listingId)) return res.sendStatus(403)
    try {
      const { rows } = await pool.query('SELECT calendar_timezone FROM listings WHERE id = $1', [result.data.listingId])
      const downloaded = await fetchCalendar(result.data.url)
      const events = parseCalendar(downloaded.body, rows[0].calendar_timezone)
      res.json({ valid: true, eventCount: events.filter((event) => !event.cancelled).length })
    } catch { res.status(422).json({ error: 'Calendrier inaccessible ou invalide.' }) }
  }))

  app.patch('/api/channel/listings/:listingId/timezone', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.listingId).success) return res.sendStatus(400)
    if (!await ownsListing(req.userId, req.params.listingId)) return res.sendStatus(403)
    const parsed = z.object({ timezone: z.string().min(1).max(64) }).safeParse(req.body)
    if (!parsed.success) return responseError(res, parsed.error)
    try { new Intl.DateTimeFormat('en', { timeZone: parsed.data.timezone }) }
    catch { return res.status(400).json({ error: 'Fuseau horaire invalide.' }) }
    await pool.query('UPDATE listings SET calendar_timezone = $2, updated_at = now() WHERE id = $1', [req.params.listingId, parsed.data.timezone])
    res.json({ timezone: parsed.data.timezone })
  }))

  app.post('/api/channel/connections', requireAuth, asyncRoute(async (req, res) => {
    const parsed = connectionInput.safeParse(req.body)
    if (!parsed.success) return responseError(res, parsed.error)
    if (!await ownsListing(req.userId, parsed.data.listingId)) return res.sendStatus(403)
    try {
      const { listingId, platform, name, url, enabled } = parsed.data
      validateCalendarUrl(url)
      const encrypted = encryptUrl(url)
      const { rows } = await pool.query(`INSERT INTO calendar_connections (listing_id, platform, name, encrypted_url, enabled, status)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [listingId, platform, name, encrypted, enabled, enabled ? 'pending' : 'disabled'])
      res.status(201).json({ id: rows[0].id })
    } catch { res.status(400).json({ error: 'URL HTTPS ou configuration de chiffrement invalide.' }) }
  }))

  app.patch('/api/channel/connections/:id', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const current = await ownedConnection(req.userId, req.params.id)
    if (!current) return res.sendStatus(404)
    const parsed = connectionPatch.safeParse(req.body)
    if (!parsed.success) return responseError(res, parsed.error)
    try {
      const data = parsed.data
      if (data.url) validateCalendarUrl(data.url)
      await pool.query(`UPDATE calendar_connections SET platform = $2, name = $3,
        encrypted_url = COALESCE($4, encrypted_url), enabled = $5,
        status = CASE WHEN NOT $5 THEN 'disabled' WHEN $4 IS NOT NULL OR NOT enabled THEN 'pending' ELSE status END,
        etag = CASE WHEN $4 IS NOT NULL THEN NULL ELSE etag END,
        last_modified = CASE WHEN $4 IS NOT NULL THEN NULL ELSE last_modified END,
        next_sync_at = now(), updated_at = now() WHERE id = $1`,
      [current.id, data.platform ?? current.platform, data.name ?? current.name, data.url ? encryptUrl(data.url) : null, data.enabled ?? current.enabled])
      res.json({ updated: true })
    } catch { res.status(400).json({ error: 'Mise à jour invalide.' }) }
  }))

  app.delete('/api/channel/connections/:id', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const connection = await ownedConnection(req.userId, req.params.id)
    if (!connection) return res.sendStatus(404)
    await pool.query('DELETE FROM calendar_connections WHERE id = $1', [connection.id])
    res.json({ deleted: true })
  }))

  app.post('/api/channel/connections/:id/sync', requireAuth, syncEnabled, outboundLimiter, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const connection = await ownedConnection(req.userId, req.params.id)
    if (!connection) return res.sendStatus(404)
    try {
      const result = await syncCalendarConnection(connection.id)
      res.status(result.busy ? 409 : 200).json(result)
    } catch { res.status(502).json({ error: 'Synchronisation échouée ; disponibilités précédentes conservées.' }) }
  }))

  app.get('/api/channel/connections/:id/logs', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const connection = await ownedConnection(req.userId, req.params.id)
    if (!connection) return res.sendStatus(404)
    const { rows } = await pool.query('SELECT id, outcome, event_count, error_code, created_at FROM calendar_sync_logs WHERE connection_id = $1 ORDER BY created_at DESC LIMIT 100', [connection.id])
    res.json({ logs: rows })
  }))

  app.post('/api/channel/blocks', requireAuth, asyncRoute(async (req, res) => {
    const parsed = blockInput.safeParse(req.body)
    if (!parsed.success) return responseError(res, parsed.error)
    const data = parsed.data
    if (!await ownsListing(req.userId, data.listingId)) return res.sendStatus(403)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await lockListing(client, data.listingId)
      const { rows } = await client.query(`INSERT INTO calendar_manual_blocks (listing_id, check_in, check_out, kind, note, created_by)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [data.listingId, data.checkIn, data.checkOut, data.kind, data.note, req.userId])
      const { rows: conflicts } = await client.query(`INSERT INTO calendar_conflicts (listing_id, source_type, source_id, other_type, other_id, classification)
        SELECT $1, 'manual', $2, 'reservation', id, 'direct_overlap' FROM reservations
        WHERE listing_id = $1 AND status IN ('pending', 'confirmed') AND check_in < $4::date AND check_out > $3::date
        ON CONFLICT DO NOTHING RETURNING id`, [data.listingId, rows[0].id, data.checkIn, data.checkOut])
      if (conflicts.length) await client.query(`INSERT INTO calendar_conflict_actions (conflict_id, actor_id, action, note)
        SELECT unnest($1::uuid[]), $2, 'created', 'Detected when adding manual block'`, [conflicts.map((item) => item.id), req.userId])
      await client.query('COMMIT')
      res.status(201).json({ id: rows[0].id })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.delete('/api/channel/blocks/:id', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const { rows } = await pool.query('SELECT listing_id FROM calendar_manual_blocks WHERE id = $1', [req.params.id])
    if (!rows.length || !await ownsListing(req.userId, rows[0].listing_id)) return res.sendStatus(404)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await lockListing(client, rows[0].listing_id)
      await client.query('DELETE FROM calendar_manual_blocks WHERE id = $1', [req.params.id])
      await client.query(`WITH updated AS (
        UPDATE calendar_conflicts SET status = 'resolved', resolution_note = 'Manual block removed', updated_at = now()
        WHERE ((source_type = 'manual' AND source_id = $1) OR (other_type = 'manual' AND other_id = $1))
          AND status = 'open' RETURNING id
      ) INSERT INTO calendar_conflict_actions (conflict_id, actor_id, action, note)
        SELECT id, $2, 'resolved', 'Manual block removed' FROM updated`, [req.params.id, req.userId])
      await client.query('COMMIT')
      res.json({ deleted: true })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.patch('/api/channel/conflicts/:id', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.id).success) return res.sendStatus(400)
    const parsed = z.object({ status: z.enum(['resolved', 'dismissed']), note: z.string().trim().min(1).max(500) }).safeParse(req.body)
    if (!parsed.success) return responseError(res, parsed.error)
    const { rows } = await pool.query('SELECT listing_id FROM calendar_conflicts WHERE id = $1', [req.params.id])
    if (!rows.length || !await ownsListing(req.userId, rows[0].listing_id)) return res.sendStatus(404)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('UPDATE calendar_conflicts SET status = $2, resolution_note = $3, resolved_by = $4, updated_at = now() WHERE id = $1',
        [req.params.id, parsed.data.status, parsed.data.note, req.userId])
      await client.query('INSERT INTO calendar_conflict_actions (conflict_id, actor_id, action, note) VALUES ($1, $2, $3, $4)',
        [req.params.id, req.userId, parsed.data.status, parsed.data.note])
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    res.json({ updated: true })
  }))

  app.post('/api/channel/listings/:listingId/export-token', requireAuth, tokenLimiter, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.listingId).success) return res.sendStatus(400)
    if (!await ownsListing(req.userId, req.params.listingId)) return res.sendStatus(403)
    const token = randomBytes(32).toString('base64url')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('UPDATE calendar_export_tokens SET revoked_at = now() WHERE listing_id = $1 AND revoked_at IS NULL', [req.params.listingId])
      await client.query('INSERT INTO calendar_export_tokens (listing_id, token_hash, created_by) VALUES ($1, $2, $3)', [req.params.listingId, hashToken(token), req.userId])
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    res.status(201).json({ path: `/api/calendars/export/${token}.ics` })
  }))

  app.delete('/api/channel/listings/:listingId/export-token', requireAuth, asyncRoute(async (req, res) => {
    if (!uuid.safeParse(req.params.listingId).success) return res.sendStatus(400)
    if (!await ownsListing(req.userId, req.params.listingId)) return res.sendStatus(403)
    await pool.query('UPDATE calendar_export_tokens SET revoked_at = now() WHERE listing_id = $1 AND revoked_at IS NULL', [req.params.listingId])
    res.json({ revoked: true })
  }))

  app.get('/api/calendars/export/:token.ics', exportLimiter, asyncRoute(async (req, res) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(req.params.token)) return res.sendStatus(404)
    const { rows } = await pool.query('SELECT listing_id FROM calendar_export_tokens WHERE token_hash = $1 AND revoked_at IS NULL', [hashToken(req.params.token)])
    if (!rows.length) return res.sendStatus(404)
    const listingId = rows[0].listing_id
    const { rows: periods } = await pool.query(`SELECT 'reservation' AS source, id, check_in, check_out FROM reservations
      WHERE listing_id = $1 AND status IN ('pending', 'confirmed') AND (expires_at IS NULL OR expires_at > now())
      UNION ALL SELECT kind, id, check_in, check_out FROM calendar_manual_blocks WHERE listing_id = $1`, [listingId])
    res.set('Cache-Control', 'private, no-store')
    res.type('text/calendar; charset=utf-8').send(exportCalendar(listingId, periods.map((row) => ({ id: row.id, source: row.source, checkIn: row.check_in, checkOut: row.check_out }))))
  }))
}
