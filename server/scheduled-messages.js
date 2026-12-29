import { z } from 'zod'
import { pool } from './db.js'
import { scheduledMessageHtml } from './message-html.js'
import { attachmentsSchema, prepareAttachments } from './attachments.js'
import { enableScheduledMessages, privilegedRoles, scheduledConfirmationConfigError, scheduledConfirmationsNotBefore } from './config.js'

const listingIdsSchema = z.array(z.string().uuid()).min(1).max(200).refine((ids) => new Set(ids).size === ids.length)
const schema = z.object({ name: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(4000), event: z.enum(['manual','confirmed','arrival','departure']), hours_before: z.coerce.number().int().min(0).max(720), send_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().default(null), enabled: z.boolean(), listingIds: listingIdsSchema, attachments: attachmentsSchema })
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const workerIntervalMs = 60_000
const workerLockKey = 'staycraft:scheduled-message-worker'

const eligibleDeliveriesSql = `SELECT t.id, r.id AS reservation_id
  FROM scheduled_messages t
  JOIN users owner ON owner.id=t.owner_id AND owner.is_active
  JOIN reservations r ON ($1::uuid IS NULL OR r.id=$1::uuid)
    AND (r.status='confirmed' OR (t.event='departure' AND r.status='completed'))
  JOIN scheduled_message_listings scope ON scope.template_id=t.id AND scope.listing_id=r.listing_id
  WHERE t.enabled AND t.event<>'manual'
    AND NOT EXISTS (SELECT 1 FROM scheduled_message_deliveries d WHERE d.template_id=t.id AND d.reservation_id=r.id)
    AND (t.event <> 'confirmed' OR $2::timestamptz IS NULL OR r.created_at >= $2::timestamptz)
    AND CASE t.event
      WHEN 'confirmed' THEN now() >= (((r.created_at AT TIME ZONE 'America/Martinique')::date + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique')
      WHEN 'arrival' THEN now() >= (((r.check_in + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique') - t.hours_before * interval '1 hour')
      WHEN 'departure' THEN now() >= (((r.check_out + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique') - t.hours_before * interval '1 hour')
      ELSE false END
  ORDER BY r.check_in, t.created_at
  LIMIT 100`

const reasonCountsSql = `SELECT reason, count(*)::int AS count FROM (
  SELECT CASE
    WHEN NOT t.enabled THEN 'template_disabled'
    WHEN t.event='manual' THEN 'manual_only'
    WHEN r.status NOT IN ('confirmed','completed') THEN 'reservation_status'
    WHEN d.id IS NOT NULL THEN 'already_sent'
    WHEN t.event='confirmed' AND $1::timestamptz IS NOT NULL AND r.created_at < $1::timestamptz THEN 'historical_confirmation'
    WHEN t.event='confirmed' AND now() < (((r.created_at AT TIME ZONE 'America/Martinique')::date + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique') THEN 'not_due'
    WHEN t.event='arrival' AND now() < (((r.check_in + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique') - t.hours_before * interval '1 hour') THEN 'not_due'
    WHEN t.event='departure' AND now() < (((r.check_out + COALESCE(t.send_time, time '00:00')) AT TIME ZONE 'America/Martinique') - t.hours_before * interval '1 hour') THEN 'not_due'
    ELSE 'not_eligible' END AS reason
  FROM scheduled_messages t
  LEFT JOIN scheduled_message_listings scope ON scope.template_id=t.id
  LEFT JOIN reservations r ON r.listing_id=scope.listing_id
  LEFT JOIN scheduled_message_deliveries d ON d.template_id=t.id AND d.reservation_id=r.id
  WHERE r.id IS NOT NULL
) reasons GROUP BY reason`

export function registerScheduledMessages(app, auth, admin, route, sanitize) {
  const enabled = (_req, res, next) => enableScheduledMessages ? next() : res.status(503).json({ error: 'Les messages programmés sont désactivés dans cet environnement.' })
  app.get('/api/admin/scheduled-messages', auth, admin, route(async (_req, res) => {
    const templates = await pool.query(`SELECT t.*, ARRAY(SELECT listing_id FROM scheduled_message_listings WHERE template_id=t.id) AS listing_ids, (SELECT count(*)::int FROM scheduled_message_deliveries d WHERE d.template_id=t.id) AS sent_count FROM scheduled_messages t ORDER BY created_at DESC`)
    const bookings = await pool.query(`SELECT r.id, r.listing_id, l.title, u.full_name, r.check_in FROM reservations r JOIN listings l ON l.id=r.listing_id JOIN users u ON u.id=r.guest_id WHERE r.status='confirmed' ORDER BY r.check_in DESC LIMIT 200`)
    const listings = await pool.query("SELECT id,title,cover_image_url AS image FROM listings WHERE status <> 'archived' ORDER BY title")
    const files = await pool.query('SELECT id,template_id,name,mime,size FROM scheduled_attachments WHERE template_id IS NOT NULL')
    const [worker, runs, reasons, historical] = await Promise.all([
      pool.query('SELECT last_started_at,last_completed_at,next_run_at,last_status,last_eligible_count,last_sent_count,last_failed_count,last_reason_counts,last_error_code,updated_at FROM scheduled_message_worker_state WHERE id=true'),
      pool.query('SELECT id,trigger,started_at,finished_at,status,eligible_count,sent_count,failed_count,reason_counts,error_code FROM scheduled_message_runs ORDER BY started_at DESC LIMIT 20'),
      pool.query(reasonCountsSql, [scheduledConfirmationsNotBefore]),
      pool.query(`SELECT count(DISTINCT r.id)::int AS count
        FROM scheduled_messages t
        JOIN users owner ON owner.id=t.owner_id AND owner.is_active
        JOIN scheduled_message_listings scope ON scope.template_id=t.id
        JOIN reservations r ON r.listing_id=scope.listing_id
        LEFT JOIN scheduled_message_deliveries d ON d.template_id=t.id AND d.reservation_id=r.id
        WHERE t.enabled AND t.event='confirmed' AND r.status='confirmed'
          AND d.id IS NULL AND $1::timestamptz IS NOT NULL AND r.created_at < $1::timestamptz`, [scheduledConfirmationsNotBefore]),
    ])
    const state = worker.rows[0] ?? { last_started_at: null, last_completed_at: null, next_run_at: null, last_status: 'never', last_eligible_count: 0, last_sent_count: 0, last_failed_count: 0, last_reason_counts: {}, last_error_code: null, updated_at: null }
    res.json({ templates: templates.rows.map((t) => ({ ...t, attachments:files.rows.filter((a) => a.template_id===t.id), body: scheduledMessageHtml(t.body, sanitize) })), bookings: bookings.rows, listings: listings.rows, capabilities: { canConfigure: true, canPreview: true, canExecute: enableScheduledMessages && !scheduledConfirmationConfigError }, worker: { enabled: enableScheduledMessages && !scheduledConfirmationConfigError, ...state, eligibility_reasons: Object.fromEntries(reasons.rows.map((row) => [row.reason, row.count])), confirmations_not_before: scheduledConfirmationsNotBefore, confirmation_restriction: scheduledConfirmationsNotBefore ? 'active' : 'not_configured', historical_confirmations_excluded: historical.rows[0].count, configuration_error: scheduledConfirmationConfigError }, runs: runs.rows })
  }))
  app.post('/api/admin/scheduled-messages', auth, admin, route(async (req, res) => {
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Modèle invalide.' })
    const data = parsed.data
    let files
    try { files=prepareAttachments(data.attachments) } catch (error) { return res.status(400).json({error:error.message}) }
    const body = scheduledMessageHtml(data.body, sanitize)
    if (!body.replace(/<[^>]*>/g, '').trim()) return res.status(400).json({ error: 'Message vide.' })
    const { rows } = await pool.query(`WITH valid AS (SELECT id FROM listings WHERE id=ANY($7::uuid[]) AND status<>'archived'),
      model AS (INSERT INTO scheduled_messages (owner_id,name,body,event,hours_before,enabled,send_time) SELECT $1,$2,$3,$4,$5,$6,$9::time WHERE (SELECT count(*) FROM valid)=cardinality($7::uuid[]) RETURNING *),
      links AS (INSERT INTO scheduled_message_listings SELECT model.id,valid.id FROM model CROSS JOIN valid),
      files AS (INSERT INTO scheduled_attachments (template_id,name,mime,size,data) SELECT model.id,a.name,a.mime,a.size,decode(a.base64,'base64') FROM model CROSS JOIN jsonb_to_recordset($8::jsonb) AS a(name text,mime text,size int,base64 text))
      SELECT * FROM model`, [req.userId,data.name,body,data.event,data.hours_before,data.enabled,data.listingIds,JSON.stringify(files),data.send_time])
    if (!rows[0]) return res.status(400).json({ error: 'Un logement sélectionné est introuvable ou archivé.' })
    res.status(201).json({ template: rows[0] })
  }))
  app.post('/api/admin/scheduled-messages/:id/duplicate', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const source = await client.query('SELECT id,owner_id,name,body,event,hours_before,send_time FROM scheduled_messages WHERE id=$1 FOR SHARE', [req.params.id])
      if (!source.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Modèle introuvable.' }) }
      const duplicate = await client.query(`INSERT INTO scheduled_messages (owner_id,name,body,event,hours_before,enabled,send_time)
        SELECT owner_id, left(name || ' (copie)', 120), body, event, hours_before, false, send_time FROM scheduled_messages WHERE id=$1 RETURNING *`, [req.params.id])
      await client.query('INSERT INTO scheduled_message_listings (template_id,listing_id) SELECT $1,listing_id FROM scheduled_message_listings WHERE template_id=$2', [duplicate.rows[0].id, req.params.id])
      await client.query('INSERT INTO scheduled_attachments (template_id,name,mime,size,data) SELECT $1,name,mime,size,data FROM scheduled_attachments WHERE template_id=$2', [duplicate.rows[0].id, req.params.id])
      await client.query('COMMIT')
      res.status(201).json({ template: duplicate.rows[0] })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))
  app.patch('/api/admin/scheduled-messages/:id', auth, admin, route(async (req, res) => {
    if (req.body.name !== undefined || req.body.body !== undefined || req.body.event !== undefined) {
      const parsed=schema.omit({attachments:true}).extend({body:z.string().trim().min(1).max(5000)}).safeParse(req.body)
      if (!z.string().uuid().safeParse(req.params.id).success || !parsed.success) return res.status(400).json({error:'Modèle invalide.'})
      const data=parsed.data, body=scheduledMessageHtml(data.body,sanitize)
      if (!body) return res.status(400).json({error:'Message vide.'})
      const client=await pool.connect()
      try {
        await client.query('BEGIN')
        const model=await client.query('SELECT id FROM scheduled_messages WHERE id=$1 FOR UPDATE',[req.params.id])
        if (!model.rowCount) {await client.query('ROLLBACK');return res.status(404).json({error:'Modèle introuvable.'})}
        const valid=await client.query("SELECT id FROM listings WHERE id=ANY($1::uuid[]) AND status<>'archived' FOR SHARE",[data.listingIds])
        if(valid.rowCount!==data.listingIds.length){await client.query('ROLLBACK');return res.status(400).json({error:'Logement invalide.'})}
        await client.query('UPDATE scheduled_messages SET name=$2,body=$3,event=$4,hours_before=$5,enabled=$6,send_time=$7::time WHERE id=$1',[req.params.id,data.name,body,data.event,data.hours_before,data.enabled,data.send_time])
        await client.query('DELETE FROM scheduled_message_listings WHERE template_id=$1',[req.params.id])
        await client.query('INSERT INTO scheduled_message_listings SELECT $1,unnest($2::uuid[])',[req.params.id,data.listingIds])
        await client.query('COMMIT');return res.json({updated:true})
      }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
    }
    if (req.body.listingIds !== undefined) {
      const ids = listingIdsSchema.safeParse(req.body.listingIds)
      if (!z.string().uuid().safeParse(req.params.id).success || !ids.success) return res.status(400).json({ error: 'Sélectionnez au moins un logement valide.' })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const model = await client.query('SELECT id FROM scheduled_messages WHERE id=$1 FOR UPDATE', [req.params.id])
        if (!model.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Modèle introuvable.' }) }
        const valid = await client.query("SELECT id FROM listings WHERE id=ANY($1::uuid[]) AND status<>'archived' FOR SHARE", [ids.data])
        if (valid.rowCount !== ids.data.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Logement introuvable ou archivé.' }) }
        await client.query('DELETE FROM scheduled_message_listings WHERE template_id=$1', [req.params.id])
        await client.query('INSERT INTO scheduled_message_listings SELECT $1,unnest($2::uuid[])', [req.params.id,ids.data])
        await client.query('COMMIT')
        return res.json({ updated: true })
      } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    }
    if (!z.string().uuid().safeParse(req.params.id).success || typeof req.body.enabled !== 'boolean') return res.status(400).json({ error: 'Données invalides.' })
    const result = await pool.query('UPDATE scheduled_messages SET enabled=$2 WHERE id=$1 AND (NOT $2 OR EXISTS (SELECT 1 FROM scheduled_message_listings WHERE template_id=$1)) RETURNING id', [req.params.id,req.body.enabled])
    res.status(result.rowCount ? 200 : 404).json({ updated: !!result.rowCount })
  }))
  app.delete('/api/admin/scheduled-messages/:id', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    await pool.query('DELETE FROM scheduled_messages WHERE id=$1', [req.params.id])
    res.status(204).end()
  }))
  app.post('/api/admin/scheduled-messages/worker/rerun', auth, admin, enabled, route(async (_req, res) => {
    const result = await runScheduledMessagesOnce({ trigger: 'manual-rerun', sanitize })
    res.status(result.skipped ? 409 : 200).json(result)
  }))
  app.post('/api/admin/scheduled-messages/:id/send', auth, admin, enabled, route(async (req, res) => {
    if (![req.params.id, req.body.reservationId].every((id) => z.string().uuid().safeParse(id).success)) return res.status(400).json({ error: 'Réservation invalide.' })
    const sent = await deliver(req.params.id, req.body.reservationId, sanitize)
    res.status(sent ? 200 : 409).json(sent ? { sent: true } : { error: 'Déjà envoyé à cette réservation ou réservation non éligible.' })
  }))
  app.post('/api/admin/scheduled-messages/:id/preview', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    const { rows } = await pool.query('SELECT body FROM scheduled_messages WHERE id=$1', [req.params.id])
    if (!rows[0]) return res.status(404).json({ error: 'ModÃ¨le introuvable.' })
    res.json({ simulated: true, html: scheduledMessageHtml(rows[0].body, sanitize) })
  }))

  app.post('/api/admin/scheduled-messages/:id/attachments', auth, admin, route(async (req,res) => {
    const parsed=attachmentsSchema.safeParse(req.body.attachments)
    if (!z.string().uuid().safeParse(req.params.id).success || !parsed.success || !parsed.data.length) return res.status(400).json({error:'Fichiers invalides.'})
    let files
    try { files=prepareAttachments(parsed.data) } catch (error) { return res.status(400).json({error:error.message}) }
    const client=await pool.connect()
    try {
      await client.query('BEGIN')
      const model=await client.query('SELECT id FROM scheduled_messages WHERE id=$1 FOR UPDATE',[req.params.id])
      if (!model.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({error:'Modèle introuvable.'}) }
      const existing=await client.query('SELECT count(*)::int AS count,COALESCE(sum(size),0)::int AS size FROM scheduled_attachments WHERE template_id=$1',[req.params.id])
      if (existing.rows[0].count+files.length>5 || existing.rows[0].size+files.reduce((sum,a)=>sum+a.size,0)>10485760) { await client.query('ROLLBACK'); return res.status(400).json({error:'Maximum 5 fichiers et 10 Mo par modèle.'}) }
      for (const a of files) await client.query('INSERT INTO scheduled_attachments (template_id,name,mime,size,data) VALUES ($1,$2,$3,$4,decode($5,\'base64\'))',[req.params.id,a.name,a.mime,a.size,a.base64])
      await client.query('COMMIT'); res.status(201).json({added:true})
    } catch(error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))
  app.delete('/api/admin/scheduled-messages/:id/attachments/:attachmentId',auth,admin,route(async(req,res)=>{
    if (![req.params.id,req.params.attachmentId].every((id)=>z.string().uuid().safeParse(id).success)) return res.status(400).json({error:'Identifiant invalide.'})
    await pool.query('UPDATE scheduled_attachments SET template_id=NULL WHERE id=$1 AND template_id=$2',[req.params.attachmentId,req.params.id])
    res.status(204).end()
  }))
  app.get('/api/attachments/:id',auth,route(async(req,res)=>{
    if (!z.string().uuid().safeParse(req.params.id).success) return res.status(400).json({error:'Identifiant invalide.'})
    const {rows}=await pool.query(`SELECT a.* FROM scheduled_attachments a WHERE a.id=$1 AND (
      (a.template_id IS NOT NULL AND EXISTS(SELECT 1 FROM users WHERE id=$2 AND role = ANY($3::text[]) AND is_active AND email_verified_at IS NOT NULL)) OR
      EXISTS(SELECT 1 FROM commercial_lease_attachments cla JOIN users lease_user ON lease_user.id=$2 WHERE cla.attachment_id=a.id AND lease_user.role = ANY($3::text[]) AND lease_user.is_active AND lease_user.email_verified_at IS NOT NULL) OR
      EXISTS(SELECT 1 FROM message_attachments ma JOIN messages m ON m.id=ma.message_id JOIN conversation_participants cp ON cp.conversation_id=m.conversation_id WHERE ma.attachment_id=a.id AND cp.user_id=$2))`,[req.params.id,req.userId,[...privilegedRoles]])
    if (!rows[0]) return res.status(404).json({error:'Fichier introuvable.'})
    res.set({'Content-Type':rows[0].mime,'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(rows[0].name)}`,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'})
    res.send(rows[0].data)
  }))
  const timer = setInterval(() => { void runScheduledMessagesOnce({ trigger: 'interval', sanitize }).catch((error) => console.error('[ScheduledMessages] worker failed', { code: error.code ?? 'worker_error' })) }, workerIntervalMs)
  timer.unref()
  void runScheduledMessagesOnce({ trigger: 'startup', sanitize }).catch((error) => console.error('[ScheduledMessages] startup failed', { code: error.code ?? 'worker_error' }))
  return timer
}

export async function runScheduledMessagesOnce({ trigger = 'interval', reservationId = null, sanitize = (value) => value } = {}) {
  if (!enableScheduledMessages) return { enabled: false, skipped: true, reason: 'disabled' }
  if (scheduledConfirmationConfigError) {
    await pool.query(`UPDATE scheduled_message_worker_state SET last_status='failed',last_error_code='scheduled_confirmation_config',updated_at=now() WHERE id=true`).catch(() => {})
    return { enabled: true, skipped: true, reason: 'configuration_error', error: scheduledConfirmationConfigError }
  }
  const client = await pool.connect()
  let runId = null
  try {
    const lock = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [workerLockKey])
    if (!lock.rows[0].acquired) return { enabled: true, skipped: true, reason: 'already_running' }
    const run = await client.query('INSERT INTO scheduled_message_runs (trigger,status) VALUES ($1,\'running\') RETURNING id', [trigger])
    runId = run.rows[0].id
    await client.query(`UPDATE scheduled_message_worker_state SET last_started_at=now(), next_run_at=now()+interval '60 seconds', last_status='running', updated_at=now() WHERE id=true`)
    const { rows } = await client.query(eligibleDeliveriesSql, [reservationId, scheduledConfirmationsNotBefore])
    let sent = 0
    let failed = 0
    const reasonCounts = {}
    for (const row of rows) {
      try {
        if (await deliver(row.id, row.reservation_id, sanitize, { allowCompleted: true, automatic: true })) sent += 1
      } catch (error) {
        failed += 1
        const code = error.code ?? 'delivery_error'
        reasonCounts[code] = (reasonCounts[code] ?? 0) + 1
        console.error('[ScheduledMessages] delivery failed', { code })
      }
    }
    const reasons = await client.query(reasonCountsSql, [scheduledConfirmationsNotBefore])
    for (const row of reasons.rows) reasonCounts[row.reason] = row.count
    await client.query(`UPDATE scheduled_message_runs SET finished_at=now(),status='completed',eligible_count=$2,sent_count=$3,failed_count=$4,reason_counts=$5::jsonb WHERE id=$1`, [runId, rows.length, sent, failed, JSON.stringify(reasonCounts)])
    await client.query(`UPDATE scheduled_message_worker_state SET last_completed_at=now(),next_run_at=now()+interval '60 seconds',last_status='completed',last_eligible_count=$1,last_sent_count=$2,last_failed_count=$3,last_reason_counts=$4::jsonb,last_error_code=NULL,updated_at=now() WHERE id=true`, [rows.length, sent, failed, JSON.stringify(reasonCounts)])
    return { enabled: true, skipped: false, runId, eligible: rows.length, sent, failed, reasonCounts }
  } catch (error) {
    if (runId) await client.query(`UPDATE scheduled_message_runs SET finished_at=now(),status='failed',error_code=$2 WHERE id=$1`, [runId, error.code ?? 'worker_error']).catch(() => {})
    await client.query(`UPDATE scheduled_message_worker_state SET last_completed_at=now(),last_status='failed',last_error_code=$1,updated_at=now() WHERE id=true`, [error.code ?? 'worker_error']).catch(() => {})
    throw error
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [workerLockKey]).catch(() => {})
    client.release()
  }
}

export async function deliverScheduledMessage(templateId, reservationId, sanitize, { automatic = true } = {}) {
  if (!enableScheduledMessages) return false
  if (scheduledConfirmationConfigError) return false
  return deliver(templateId, reservationId, sanitize, { automatic })
}

async function deliver(templateId, reservationId, sanitize, { allowCompleted = false, automatic = false } = {}) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(`SELECT t.*, r.guest_id, r.listing_id, r.check_in, r.check_out, l.title, l.address, l.wifi_network, l.wifi_password, l.host_id, u.full_name
      FROM scheduled_messages t JOIN users owner ON owner.id=t.owner_id AND owner.is_active
      JOIN reservations r ON r.id=$2 AND (r.status='confirmed' OR ($3 AND t.event='departure' AND r.status='completed')) JOIN listings l ON l.id=r.listing_id JOIN users u ON u.id=r.guest_id WHERE t.id=$1
      AND EXISTS (SELECT 1 FROM scheduled_message_listings WHERE template_id=t.id AND listing_id=r.listing_id)
      AND (NOT $4::boolean OR t.event <> 'confirmed' OR $5::timestamptz IS NULL OR r.created_at >= $5::timestamptz)
      FOR SHARE OF t,r`, [templateId, reservationId, allowCompleted, automatic, scheduledConfirmationsNotBefore])
    const row = rows[0]
    if (!row) { await client.query('ROLLBACK'); return false }
    const claimed = await client.query('INSERT INTO scheduled_message_deliveries (template_id,reservation_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id', [templateId,reservationId])
    if (!claimed.rowCount) { await client.query('ROLLBACK'); return false }
    const values = { voyageur: row.full_name, logement: row.title, adresse: row.address || 'Adresse à confirmer auprès de votre hôte', reseau: row.wifi_network || 'Réseau à confirmer auprès de votre hôte', motdepasse: row.wifi_password || 'Mot de passe à confirmer auprès de votre hôte', arrivee: new Date(row.check_in).toLocaleDateString('fr-FR', {timeZone:'UTC'}), depart: new Date(row.check_out).toLocaleDateString('fr-FR', {timeZone:'UTC'}) }
    const html = scheduledMessageHtml(row.body, sanitize)
    const body = scheduledMessageHtml(html.replace(/\{\{(voyageur|logement|adresse|reseau|motdepasse|arrivee|depart)\}\}/g, (_, key) => escape(values[key])), sanitize)
    if (!body) throw new Error('Message programmé vide')
    if (body.length > 5000) throw new Error('Message personnalisé trop long')
    const conversation = await client.query(`INSERT INTO conversations (reservation_id,listing_id) VALUES ($1,$2) ON CONFLICT (reservation_id) WHERE reservation_id IS NOT NULL DO UPDATE SET updated_at=now() RETURNING id`, [reservationId,row.listing_id])
    const conversationId = conversation.rows[0].id
    await client.query('INSERT INTO conversation_participants (conversation_id,user_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING', [conversationId,[row.guest_id,row.host_id,row.owner_id]])
    const message = await client.query('INSERT INTO messages (conversation_id,sender_id,body) VALUES ($1,$2,$3) RETURNING id', [conversationId,row.owner_id,body])
    await client.query('INSERT INTO message_attachments (message_id,attachment_id) SELECT $1,id FROM scheduled_attachments WHERE template_id=$2',[message.rows[0].id,templateId])
    await client.query('UPDATE scheduled_message_deliveries SET message_id=$2 WHERE id=$1', [claimed.rows[0].id,message.rows[0].id])
    await client.query('UPDATE conversations SET updated_at=now() WHERE id=$1', [conversationId])
    await client.query(`INSERT INTO notifications (user_id,kind,payload) SELECT user_id,'new_message',jsonb_build_object('conversationId',$1::text) FROM conversation_participants WHERE conversation_id=$1::uuid AND user_id<>$2`, [conversationId,row.owner_id])
    await client.query('COMMIT')
    return true
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}
