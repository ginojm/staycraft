import { z } from 'zod'
import { pool } from './db.js'

const text = (max) => z.string().trim().max(max).default('')
const optionalDigits = (length) => z.string().trim().regex(new RegExp(`^(?:[0-9]{${length}})?$`)).default('')
export const legalEntitySchema = z.object({
  legalName: z.string().trim().min(2).max(160), tradingName: z.string().trim().min(1).max(120),
  legalForm: z.string().trim().min(1).max(80), registrationNumber: z.string().trim().min(1).max(80),
  vatNumber: z.string().trim().max(80).nullable().optional(), addressLine: z.string().trim().min(1).max(240),
  postalCode: z.string().trim().min(1).max(20), city: z.string().trim().min(1).max(120), country: z.string().trim().min(1).max(80),
  vatRegime: z.enum(['normal', 'franchise', 'exempt']), vatDefaultRateBps: z.number().int().min(0).max(10000),
  invoicePrefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/), validFrom: z.iso.date(),
  shareCapital: z.string().trim().regex(/^(?:\d+(?:[.,]\d{1,2})?)?$/).max(30).default(''),
  siren: optionalDigits(9), siret: optionalDigits(14), rcs: text(160),
  billingEmail: z.union([z.literal(''), z.email()]).default(''), billingPhone: text(40),
  logoUrl: z.union([z.literal(''), z.url().refine((value) => new URL(value).protocol === 'https:', 'URL HTTPS obligatoire.')]).default(''),
  legalNotices: text(10000), versionNo: z.number().int().positive().optional(),
}).refine((data) => !data.siren || !data.siret || data.siret.startsWith(data.siren), { message: 'Le SIRET doit commencer par le SIREN.', path: ['siret'] })

export function entitySnapshot(row) {
  if (!row) return null
  return { ...(row.legal_details || {}), legalName: row.legal_name, tradingName: row.trading_name, legalForm: row.legal_form, registrationNumber: row.registration_number, vatNumber: row.vat_number, addressLine: row.address_line, postalCode: row.postal_code, city: row.city, country: row.country, vatRegime: row.vat_regime, vatDefaultRateBps: row.vat_default_rate_bps, invoicePrefix: row.invoice_prefix, versionNo: row.version_no, validFrom: row.valid_from instanceof Date ? row.valid_from.toISOString().slice(0, 10) : String(row.valid_from).slice(0, 10) }
}
const activeSql = 'SELECT * FROM billing_legal_entity_versions WHERE valid_from <= CURRENT_DATE AND (valid_to IS NULL OR valid_to >= CURRENT_DATE) ORDER BY valid_from DESC,version_no DESC LIMIT 1'

export function registerLegalEntityRoutes(app, auth, admin, route) {
  app.get('/api/admin/billing/legal-entities/current', auth, admin, route(async (_req, res) => {
    const row = (await pool.query(activeSql)).rows[0]
    const any = (await pool.query('SELECT 1 FROM billing_legal_entity_versions LIMIT 1')).rowCount
    res.json({ entity: entitySnapshot(row), configurationRequired: !any, hasScheduledEntity: !row && Boolean(any) })
  }))
  const save = (initial) => route(async (req, res) => {
    const data = legalEntitySchema.parse(req.body)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      // Serializes initial configuration and version numbering, including an empty table.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staycraft:legal-entity',0))")
      const current = (await client.query(`${activeSql} FOR UPDATE`)).rows[0]
      const any = (await client.query('SELECT 1 FROM billing_legal_entity_versions LIMIT 1')).rowCount
      if (initial && any) { await client.query('ROLLBACK'); return res.status(409).json({ code: 'LEGAL_ENTITY_ALREADY_CONFIGURED', error: 'Une identité est déjà configurée. Actualisez puis modifiez l’identité active.' }) }
      if (!initial && !current) { await client.query('ROLLBACK'); return res.status(409).json({ code: 'LEGAL_ENTITY_NOT_CONFIGURED', error: any ? 'Aucune identité active aujourd’hui ; une configuration est planifiée.' : 'Configurez d’abord l’identité juridique avec le formulaire de configuration initiale.' }) }
      if (current && data.versionNo && current.version_no !== data.versionNo) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Cette identité a été modifiée. Actualisez avant d’enregistrer.' }) }
      const today = (await client.query('SELECT CURRENT_DATE::text AS today')).rows[0].today
      if (data.validFrom > today) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'La date d’effet de l’identité active ne peut pas être future.' }) }
      const { shareCapital, siren, siret, rcs, billingEmail, billingPhone, logoUrl, legalNotices } = data
      const details = { ...(current?.legal_details || {}), shareCapital, siren, siret, rcs, billingEmail, billingPhone, logoUrl, legalNotices }
      // Append-only revisions, even on the same day. Issued invoices keep their snapshot.
      const effectiveFrom = initial ? data.validFrom : today
      const result = await client.query(`INSERT INTO billing_legal_entity_versions
        (version_no,legal_name,trading_name,legal_form,registration_number,vat_number,address_line,postal_code,city,country,vat_regime,vat_default_rate_bps,invoice_prefix,valid_from,created_by,legal_details)
        SELECT COALESCE(max(version_no),0)+1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb FROM billing_legal_entity_versions RETURNING *`,
      [data.legalName,data.tradingName,data.legalForm,data.registrationNumber,data.vatNumber ?? null,data.addressLine,data.postalCode,data.city,data.country,data.vatRegime,data.vatDefaultRateBps,data.invoicePrefix,effectiveFrom,req.userId,JSON.stringify(details)])
      await client.query('COMMIT')
      res.status(initial ? 201 : 200).json({ entity: entitySnapshot(result.rows[0]), mode: initial ? 'created' : 'new_version' })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  })
  app.post('/api/admin/billing/legal-entities', auth, admin, save(true))
  app.patch('/api/admin/billing/legal-entities/current', auth, admin, save(false))
}
