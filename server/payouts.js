import { z } from 'zod'
import { pool } from './db.js'
import { enablePayouts } from './config.js'

const entry = z.object({ listingId: z.string().uuid(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v), amount: z.number().positive().max(999999999).refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001), reference: z.string().trim().min(1).max(180), status: z.enum(['paid', 'scheduled']).default('paid'), note: z.string().trim().max(2000).default('') })

export function registerPayouts(app, auth, admin, route) {
  const enabled = (_req, res, next) => enablePayouts ? next() : res.status(503).json({ error: 'Les versements sont désactivés dans cet environnement.' })
  app.get('/api/admin/payouts', auth, admin, route(async (_req, res) => {
    const [payments, listings] = await Promise.all([
      pool.query(`
        SELECT p.id::text, p.listing_id AS "listingId", to_char(p.paid_on, 'YYYY-MM-DD') AS date,
               p.amount::float8 AS amount, p.reference, p.note, p.status, l.title
        FROM payouts p
        JOIN listings l ON l.id=p.listing_id
        UNION ALL
        SELECT ('reservation-' || r.id::text) AS id, r.listing_id AS "listingId",
               to_char(r.check_out, 'YYYY-MM-DD') AS date, r.total_amount::float8 AS amount,
               ('reservation-' || r.id::text) AS reference,
               CASE WHEN r.status='completed' THEN 'Versement issu d’un séjour terminé' ELSE 'Versement estimé après le séjour' END AS note,
               CASE WHEN r.status='completed' THEN 'paid' ELSE 'scheduled' END AS status, l.title
        FROM reservations r
        JOIN listings l ON l.id=r.listing_id
        WHERE r.status IN ('confirmed','completed') AND l.status <> 'archived'
        ORDER BY date DESC`),
      pool.query("SELECT id, title FROM listings WHERE status <> 'archived' ORDER BY title"),
    ])
    res.json({ payments: payments.rows, listings: listings.rows, capabilities: { canConfigure: enablePayouts, canSimulate: true, canExecute: enablePayouts } })
  }))
  app.post('/api/admin/payouts/simulate', auth, admin, route(async (req, res) => {
    const parsed = z.object({ payments: z.array(entry).min(1).max(1000) }).safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Paiements invalides : vÃ©rifiez les dates, montants et rÃ©fÃ©rences (1 000 lignes maximum).' })
    const listingIds = [...new Set(parsed.data.payments.map((payment) => payment.listingId))]
    const listings = await pool.query("SELECT id FROM listings WHERE id=ANY($1::uuid[]) AND status <> 'archived'", [listingIds])
    if (listings.rowCount !== listingIds.length) return res.status(400).json({ error: 'Logement introuvable ou archivÃ©.' })
    res.json({ simulated: true, count: parsed.data.payments.length, total: parsed.data.payments.reduce((sum, payment) => sum + payment.amount, 0), payments: parsed.data.payments })
  }))
  app.post('/api/admin/payouts', auth, admin, enabled, route(async (req, res) => {
    const parsed = z.object({ payments: z.array(entry).min(1).max(1000) }).safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Paiements invalides : vérifiez les dates, montants et références (1 000 lignes maximum).' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      for (const p of parsed.data.payments) {
        const inserted = await client.query("INSERT INTO payouts (listing_id, created_by, paid_on, amount, reference, note, status) SELECT id,$2,$3,$4,$5,$6,$7 FROM listings WHERE id=$1 AND status <> 'archived' RETURNING id", [p.listingId, req.userId, p.date, p.amount, p.reference, p.note, p.status])
        if (!inserted.rowCount) throw new Error('INVALID_LISTING')
      }
      await client.query('COMMIT')
      res.status(201).json({ count: parsed.data.payments.length })
    } catch (error) {
      await client.query('ROLLBACK')
      if (error.code === '23505') return res.status(409).json({ error: 'Référence déjà utilisée : aucun paiement de cet envoi n’a été enregistré.' })
      if (error.message === 'INVALID_LISTING') return res.status(400).json({ error: 'Logement introuvable ou archivé : aucun paiement enregistré.' })
      throw error
    } finally { client.release() }
  }))
}
