import { z } from 'zod'
import { pool } from './db.js'
import { attachmentsSchema, prepareAttachments } from './attachments.js'
import { entitySnapshot, registerLegalEntityRoutes } from './legal-entities.js'
import { syncLeaseValidations } from './lease-validation.js'
import { calculateVariableRent } from './contract-rent.js'

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const leaseInput = z.object({ listingId: z.string().uuid(), contractReference: z.string().trim().min(1).max(160), signedOn: date.nullable().optional(), startsOn: date, endsOn: date.nullable().optional(), variableRentBps: z.number().int().min(0).max(10000), rentBase: z.enum(['lodging_excluding_vat', 'lodging_including_vat', 'operating_revenue_excluding_vat', 'operating_revenue_including_vat']), notes: z.string().trim().max(5000).default('') })
const lineInput = z.object({ category: z.enum(['lodging', 'annex', 'vat', 'tourist_tax']), description: z.string().trim().min(1).max(500), quantity: z.number().positive().max(100000).default(1), unitAmountExclVatCents: z.number().int().min(0), subtotalExclVatCents: z.number().int().min(0), vatRateBps: z.number().int().min(0).max(10000).default(0), vatCents: z.number().int().min(0).default(0), totalCents: z.number().int().min(0), metadata: z.record(z.string(), z.unknown()).default({}) })
const invoiceInput = z.object({ invoiceType: z.enum(['deposit', 'final', 'credit']), status: z.enum(['draft', 'issued']).default('draft'), reservationId: z.string().uuid().nullable().optional(), originalInvoiceId: z.string().uuid().nullable().optional(), customer: z.record(z.string(), z.unknown()), lines: z.array(lineInput).min(1).max(100) })

async function currentEntity(onDate = new Date().toISOString().slice(0, 10)) {
  return (await pool.query(`SELECT * FROM billing_legal_entity_versions WHERE valid_from <= $1 AND (valid_to IS NULL OR valid_to >= $1) ORDER BY valid_from DESC, version_no DESC LIMIT 1`, [onDate])).rows[0] || null
}

function invoiceNumber(prefix, sequence) { return `${prefix}-${new Date().getUTCFullYear()}-${String(sequence).padStart(6, '0')}` }
const leaseOverviewSql=`SELECT l.*, EXTRACT(YEAR FROM l.starts_on)::int AS accounting_year, li.title AS listing_title, u.full_name AS owner_name,
  COALESCE((SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'mime', a.mime, 'size', a.size) ORDER BY a.name)
    FROM commercial_lease_attachments cla JOIN scheduled_attachments a ON a.id=cla.attachment_id WHERE cla.lease_id=l.id), '[]'::json) AS contract_documents
  FROM commercial_leases l JOIN listings li ON li.id=l.listing_id JOIN users u ON u.id=l.owner_id
  -- The table exercise is the lease's start year, not every year it remains active.
  -- Contract overlap remains unchanged in statement generation below.
  WHERE ($1::int IS NULL OR (l.starts_on>=make_date($1,1,1) AND l.starts_on<make_date($1+1,1,1)))
  ORDER BY l.updated_at DESC,l.id LIMIT CASE WHEN $1::int IS NULL THEN 500 ELSE NULL END`

export function registerBillingRoutes(app, auth, admin, route) {
  registerLegalEntityRoutes(app, auth, admin, route)
  app.get('/api/admin/billing/overview', auth, admin, route(async (req, res) => {
    const exercises=(await pool.query(`SELECT EXTRACT(YEAR FROM (CURRENT_TIMESTAMP AT TIME ZONE 'America/Martinique'))::int AS current,
      EXTRACT(YEAR FROM COALESCE((SELECT min(day) FROM (
        SELECT min(starts_on) AS day FROM commercial_leases UNION ALL SELECT min(period_start) FROM owner_revenue_statements
        UNION ALL SELECT min((COALESCE(issued_at,created_at) AT TIME ZONE 'America/Martinique')::date) FROM billing_invoices
      ) recorded), (CURRENT_TIMESTAMP AT TIME ZONE 'America/Martinique')::date))::int AS minimum`)).rows[0]
    exercises.maximum=exercises.current+1
    exercises.minimum=Math.min(exercises.minimum,exercises.maximum)
    const yearInput=z.union([z.literal('current'),z.coerce.number().int().min(1).max(exercises.maximum)]).optional()
    const input=z.object({leaseYear:yearInput,statementYear:yearInput,invoiceYear:yearInput,documentYear:yearInput,deletionYear:yearInput}).parse(req.query)
    const selected=value=>value==='current'?Math.max(exercises.minimum,exercises.current):value==null?null:Math.max(exercises.minimum,value)
    const filters={leaseYear:selected(input.leaseYear),statementYear:selected(input.statementYear),invoiceYear:selected(input.invoiceYear),documentYear:selected(input.documentYear),deletionYear:selected(input.deletionYear)}
    await syncLeaseValidations()
    const [entity, versions, leases, invoices, statements, reservations] = await Promise.all([
      currentEntity(),
      pool.query('SELECT * FROM billing_legal_entity_versions ORDER BY valid_from DESC, version_no DESC LIMIT 50'),
      pool.query(leaseOverviewSql,[filters.leaseYear]),
      pool.query(`SELECT id, invoice_number, invoice_type, status, reservation_id, total_cents, issued_at, created_at FROM billing_invoices
        WHERE ($1::int IS NULL OR EXTRACT(YEAR FROM (COALESCE(issued_at,created_at) AT TIME ZONE 'America/Martinique'))=$1)
        ORDER BY created_at DESC,id LIMIT CASE WHEN $1::int IS NULL THEN 100 ELSE NULL END`,[filters.invoiceYear]),
      pool.query(`SELECT s.*, u.full_name AS owner_name FROM owner_revenue_statements s JOIN users u ON u.id=s.owner_id
        WHERE ($1::int IS NULL OR (s.period_start<=make_date($1,12,31) AND s.period_end>=make_date($1,1,1)))
        ORDER BY period_start DESC,created_at DESC,s.id LIMIT CASE WHEN $1::int IS NULL THEN 100 ELSE NULL END`,[filters.statementYear]),
      pool.query(`SELECT r.id, r.check_in, r.check_out, r.status, guest.full_name AS guest_name, l.title FROM reservations r JOIN users guest ON guest.id=r.guest_id JOIN listings l ON l.id=r.listing_id ORDER BY r.created_at DESC LIMIT 200`),
    ])
    const supportingLeases=filters.leaseYear===null?leases.rows:(await pool.query(leaseOverviewSql,[null])).rows
    const leaseCache=new Map([[null,Promise.resolve(supportingLeases)],[filters.leaseYear,Promise.resolve(leases.rows)]])
    const forYear=year=>{if(!leaseCache.has(year))leaseCache.set(year,pool.query(leaseOverviewSql,[year]).then(result=>result.rows));return leaseCache.get(year)}
    const [documentLeases,deletionLeases]=await Promise.all([forYear(filters.documentYear),forYear(filters.deletionYear)])
    res.json({ exercises,filters,supportingLeases,documentLeases,deletionLeases,entity: entitySnapshot(entity), versions: versions.rows, leases: leases.rows, invoices: invoices.rows, statements: statements.rows, reservations: reservations.rows, capabilities: { automaticOwnerPayouts: false, manualOwnerPayouts: false, reason: 'Les reversements restent désactivés tant que chaque bail n’est pas validé juridiquement, comptablement et bancairement.' } })
  }))

  app.post('/api/admin/billing/leases', auth, admin, route(async (req, res) => {
    const data = leaseInput.parse(req.body)
    const listing = (await pool.query("SELECT host_id FROM listings WHERE id=$1 AND status <> 'archived'", [data.listingId])).rows[0]
    if (!listing) return res.status(404).json({ error: 'Logement introuvable.' })
    const result = await pool.query(`INSERT INTO commercial_leases (listing_id, owner_id, contract_reference, signed_on, starts_on, ends_on, variable_rent_bps, rent_base, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [data.listingId, listing.host_id, data.contractReference, data.signedOn ?? null, data.startsOn, data.endsOn ?? null, data.variableRentBps, data.rentBase, data.notes, req.userId])
    res.status(201).json({ lease: result.rows[0] })
  }))

  app.patch('/api/admin/billing/leases/:leaseId', auth, admin, route(async (req, res) => {
    const data = leaseInput.partial().extend({ legalValidationStatus: z.enum(['pending', 'validated', 'rejected']).optional(), accountingValidationStatus: z.enum(['pending', 'validated', 'rejected']).optional(), bankingValidationStatus: z.enum(['pending', 'validated', 'rejected']).optional(), ownerPayoutsEnabled: z.boolean().optional() }).parse(req.body)
    const existing = (await pool.query('SELECT * FROM commercial_leases WHERE id=$1', [req.params.leaseId])).rows[0]
    if (!existing) return res.status(404).json({ error: 'Bail commercial introuvable.' })
    const next = { legalValidationStatus: data.legalValidationStatus ?? existing.legal_validation_status, accountingValidationStatus: data.accountingValidationStatus ?? existing.accounting_validation_status, bankingValidationStatus: data.bankingValidationStatus ?? existing.banking_validation_status, ownerPayoutsEnabled: data.ownerPayoutsEnabled ?? existing.owner_payouts_enabled }
    if (next.ownerPayoutsEnabled && Object.values(next).slice(0, 3).some((status) => status !== 'validated')) return res.status(409).json({ error: 'Reversement refusé : validations juridique, comptable et bancaire obligatoires.' })
    const editable = { listing_id: data.listingId, contract_reference: data.contractReference, signed_on: data.signedOn, starts_on: data.startsOn, ends_on: data.endsOn, variable_rent_bps: data.variableRentBps, rent_base: data.rentBase, notes: data.notes, legal_validation_status: next.legalValidationStatus, accounting_validation_status: next.accountingValidationStatus, banking_validation_status: next.bankingValidationStatus, owner_payouts_enabled: next.ownerPayoutsEnabled }
    const updates = Object.entries(editable).filter(([, value]) => value !== undefined); if (!updates.length) return res.status(400).json({ error: 'Aucune modification.' }); const values = [req.params.leaseId]; const clauses = updates.map(([key, value], index) => { values.push(value); return `${key}=$${index + 2}` })
    const result = await pool.query(`UPDATE commercial_leases SET ${clauses.join(', ')}, updated_at=now() WHERE id=$1 RETURNING *`, values)
    res.json({ lease: result.rows[0] })
  }))

  app.post('/api/admin/billing/leases/:leaseId/documents', auth, admin, route(async (req, res) => {
    const parsed = attachmentsSchema.safeParse(req.body.attachments)
    if (!z.string().uuid().safeParse(req.params.leaseId).success || !parsed.success || !parsed.data.length) return res.status(400).json({ error: 'Fichiers invalides.' })
    let files
    try { files = prepareAttachments(parsed.data) } catch (error) { return res.status(400).json({ error: error.message }) }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const lease = await client.query('SELECT id FROM commercial_leases WHERE id=$1 FOR UPDATE', [req.params.leaseId])
      if (!lease.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Bail commercial introuvable.' }) }
      const existing = await client.query('SELECT count(*)::int AS count, COALESCE(sum(a.size),0)::int AS size FROM commercial_lease_attachments cla JOIN scheduled_attachments a ON a.id=cla.attachment_id WHERE cla.lease_id=$1', [req.params.leaseId])
      if (existing.rows[0].count + files.length > 5 || existing.rows[0].size + files.reduce((sum, file) => sum + file.size, 0) > 10485760) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Maximum 5 fichiers et 10 Mo par bail.' }) }
      const added = []
      for (const file of files) {
        const attachment = await client.query("INSERT INTO scheduled_attachments (name,mime,size,data) VALUES ($1,$2,$3,decode($4,'base64')) RETURNING id,name,mime,size", [file.name, file.mime, file.size, file.base64])
        await client.query('INSERT INTO commercial_lease_attachments (lease_id,attachment_id) VALUES ($1,$2)', [req.params.leaseId, attachment.rows[0].id])
        added.push(attachment.rows[0])
      }
      await client.query('COMMIT'); res.status(201).json({ documents: added })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.delete('/api/admin/billing/leases/:leaseId', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.leaseId).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const lease = await client.query('SELECT id FROM commercial_leases WHERE id=$1 FOR UPDATE', [req.params.leaseId])
      if (!lease.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Bail commercial introuvable.' }) }
      const statements = await client.query('SELECT 1 FROM owner_revenue_statements WHERE lease_id=$1 LIMIT 1', [req.params.leaseId])
      if (statements.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ce suivi ne peut pas être supprimé car des relevés mensuels lui sont rattachés.' }) }
      await client.query('DELETE FROM scheduled_attachments a USING commercial_lease_attachments cla WHERE cla.lease_id=$1 AND cla.attachment_id=a.id', [req.params.leaseId])
      const deleted = await client.query('DELETE FROM commercial_leases WHERE id=$1 RETURNING id', [req.params.leaseId])
      await client.query('COMMIT')
      res.json({ deleted: deleted.rows[0].id })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.delete('/api/admin/billing/leases/:leaseId/documents/:attachmentId', auth, admin, route(async (req, res) => {
    if (![req.params.leaseId, req.params.attachmentId].every((id) => z.string().uuid().safeParse(id).success)) return res.status(400).json({ error: 'Identifiant invalide.' })
    const result = await pool.query(`DELETE FROM scheduled_attachments a USING commercial_lease_attachments cla WHERE cla.lease_id=$1 AND cla.attachment_id=$2 AND cla.attachment_id=a.id RETURNING a.id`, [req.params.leaseId, req.params.attachmentId])
    if (!result.rowCount) return res.status(404).json({ error: 'Document introuvable.' })
    res.status(204).end()
  }))

  app.delete('/api/admin/billing/invoices/:invoiceId', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.invoiceId).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const invoice = (await client.query('SELECT id,status,issued_at FROM billing_invoices WHERE id=$1 FOR UPDATE', [req.params.invoiceId])).rows[0]
      if (!invoice) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Facture introuvable.' }) }
      if (invoice.status !== 'draft' || invoice.issued_at) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Une facture émise ne peut pas être supprimée. Établissez un avoir si nécessaire.' }) }
      if ((await client.query('SELECT 1 FROM billing_invoices WHERE original_invoice_id=$1 LIMIT 1', [invoice.id])).rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ce brouillon est référencé par une autre facture.' }) }
      await client.query('DELETE FROM billing_invoices WHERE id=$1', [invoice.id])
      await client.query('COMMIT')
      res.json({ deleted: invoice.id })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.get('/api/admin/billing/invoices/:invoiceId', auth, admin, route(async (req, res) => {
    const invoice = (await pool.query('SELECT * FROM billing_invoices WHERE id=$1', [req.params.invoiceId])).rows[0]
    if (!invoice) return res.status(404).json({ error: 'Facture introuvable.' })
    const lines = await pool.query('SELECT * FROM billing_invoice_lines WHERE invoice_id=$1 ORDER BY id', [req.params.invoiceId])
    res.json({ invoice, lines: lines.rows })
  }))

  app.post('/api/admin/billing/invoices', auth, admin, route(async (req, res) => {
    const data = invoiceInput.parse(req.body); const entity = await currentEntity(); if (!entity) return res.status(409).json({ error: 'Configurez d’abord l’identité légale de GINOT-IMMO SAS.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const sequence = await client.query('UPDATE billing_invoice_sequences SET next_value=next_value+1, updated_at=now() WHERE id=true RETURNING next_value-1 AS value')
      const number = invoiceNumber(entity.invoice_prefix, sequence.rows[0].value)
      const subtotal = data.lines.reduce((sum, line) => sum + line.subtotalExclVatCents, 0); const vat = data.lines.reduce((sum, line) => sum + line.vatCents, 0); const touristTax = data.lines.filter((line) => line.category === 'tourist_tax').reduce((sum, line) => sum + line.totalCents, 0); const total = data.lines.reduce((sum, line) => sum + line.totalCents, 0)
      const issuedAt = data.status === 'issued' ? new Date() : null
      const inserted = await client.query(`INSERT INTO billing_invoices (invoice_number, invoice_type, status, reservation_id, original_invoice_id, issuer_snapshot, customer_snapshot, subtotal_excl_vat_cents, vat_cents, tourist_tax_cents, total_cents, issued_at, created_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13) RETURNING *`, [number, data.invoiceType, data.status, data.reservationId ?? null, data.originalInvoiceId ?? null, JSON.stringify(entitySnapshot(entity)), JSON.stringify(data.customer), subtotal, vat, touristTax, total, issuedAt, req.userId])
      for (const line of data.lines) await client.query(`INSERT INTO billing_invoice_lines (invoice_id, category, description, quantity, unit_amount_excl_vat_cents, subtotal_excl_vat_cents, vat_rate_bps, vat_cents, total_cents, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`, [inserted.rows[0].id, line.category, line.description, line.quantity, line.unitAmountExclVatCents, line.subtotalExclVatCents, line.vatRateBps, line.vatCents, line.totalCents, JSON.stringify(line.metadata)])
      await client.query('COMMIT'); res.status(201).json({ invoice: inserted.rows[0] })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.post('/api/admin/billing/invoices/from-reservation', auth, admin, route(async (req, res) => {
    const data = z.object({ reservationId: z.string().uuid(), invoiceType: z.enum(['deposit', 'final', 'credit']).default('final'), status: z.enum(['draft', 'issued']).default('issued'), originalInvoiceId: z.string().uuid().nullable().optional() }).parse(req.body)
    if (data.invoiceType === 'final' && data.status === 'issued') {
      const existing = (await pool.query("SELECT * FROM billing_invoices WHERE reservation_id=$1 AND invoice_type='final' AND status='issued' ORDER BY created_at DESC LIMIT 1", [data.reservationId])).rows[0]
      if (existing) return res.json({ invoice: existing, reused: true })
    }
    const entity = await currentEntity(); if (!entity) return res.status(409).json({ error: 'Configurez d’abord l’identité légale de GINOT-IMMO SAS.' })
    const reservation = (await pool.query(`SELECT r.*, guest.full_name AS guest_name, guest.email AS guest_email, guest.address AS guest_address, l.title, l.city FROM reservations r JOIN users guest ON guest.id=r.guest_id JOIN listings l ON l.id=r.listing_id WHERE r.id=$1`, [data.reservationId])).rows[0]
    const snapshot = (await pool.query('SELECT * FROM reservation_pricing_snapshots WHERE reservation_id=$1', [data.reservationId])).rows[0]
    if (!reservation) return res.status(404).json({ error: 'Réservation introuvable.' })
    if (!snapshot) return res.status(409).json({ code: 'INVOICE_PRICING_MISSING', error: 'Cette ancienne réservation ne possède pas de détail tarifaire historique. La génération automatique est impossible sans ventilation fiable de l’hébergement, des frais et de la taxe de séjour. Aucune facture n’a été créée. Utilisez les montants historiques vérifiés pour établir la facture.' })
    const rate = Number(snapshot.input?.billingVat?.rateBps ?? (entity.vat_regime === 'normal' ? entity.vat_default_rate_bps : 0)); const lines = []
    const addLine = (category, description, amount) => { if (Number(amount) > 0) { const subtotal = snapshot.input?.billingVat?.addedToTotal ? Number(amount) : Math.round(Number(amount) * 10000 / (10000 + rate)); const vatCents = snapshot.input?.billingVat?.addedToTotal ? Math.round(subtotal * rate / 10000) : Number(amount) - subtotal; lines.push({ category, description, quantity: 1, unitAmountExclVatCents: subtotal, subtotalExclVatCents: subtotal, vatRateBps: rate, vatCents, totalCents: subtotal + vatCents, metadata: { reservationId: data.reservationId } }) } }
    addLine('lodging', `Hébergement · ${reservation.title}`, snapshot.gross_lodging_cents - snapshot.discounts_cents); addLine('annex', 'Frais annexes et prestations', Number(snapshot.addons_cents) + Number(snapshot.cleaning_cents) + Number(snapshot.linen_cents) + Number(snapshot.service_fee_cents));
    if (Number(snapshot.tourist_tax_cents) > 0) lines.push({ category: 'tourist_tax', description: 'Taxe de séjour', quantity: 1, unitAmountExclVatCents: Number(snapshot.tourist_tax_cents), subtotalExclVatCents: Number(snapshot.tourist_tax_cents), vatRateBps: 0, vatCents: 0, totalCents: Number(snapshot.tourist_tax_cents), metadata: { taxRuleId: snapshot.tax_rule_id } })
    const client = await pool.connect()
    try { await client.query('BEGIN'); const sequence = await client.query('UPDATE billing_invoice_sequences SET next_value=next_value+1, updated_at=now() WHERE id=true RETURNING next_value-1 AS value'); const number = invoiceNumber(entity.invoice_prefix, sequence.rows[0].value); const subtotal = lines.reduce((sum, line) => sum + line.subtotalExclVatCents, 0); const vat = lines.reduce((sum, line) => sum + line.vatCents, 0); const touristTax = lines.filter((line) => line.category === 'tourist_tax').reduce((sum, line) => sum + line.totalCents, 0); const total = lines.reduce((sum, line) => sum + line.totalCents, 0); const issuedAt = data.status === 'issued' ? new Date() : null; const customer = { name: reservation.guest_name, email: reservation.guest_email, address: reservation.guest_address, reservationId: data.reservationId }; const inserted = await client.query(`INSERT INTO billing_invoices (invoice_number, invoice_type, status, reservation_id, original_invoice_id, issuer_snapshot, customer_snapshot, subtotal_excl_vat_cents, vat_cents, tourist_tax_cents, total_cents, issued_at, created_by) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13) RETURNING *`, [number, data.invoiceType, data.status, data.reservationId, data.originalInvoiceId ?? null, JSON.stringify(entitySnapshot(entity)), JSON.stringify(customer), subtotal, vat, touristTax, total, issuedAt, req.userId]); for (const line of lines) await client.query(`INSERT INTO billing_invoice_lines (invoice_id, category, description, quantity, unit_amount_excl_vat_cents, subtotal_excl_vat_cents, vat_rate_bps, vat_cents, total_cents, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`, [inserted.rows[0].id, line.category, line.description, line.quantity, line.unitAmountExclVatCents, line.subtotalExclVatCents, line.vatRateBps, line.vatCents, line.totalCents, JSON.stringify(line.metadata)]); await client.query('COMMIT'); res.status(201).json({ invoice: inserted.rows[0] }) } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.delete('/api/admin/billing/statements/:statementId', auth, admin, route(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.statementId).success) return res.status(400).json({ error: 'Identifiant invalide.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const statement = (await client.query('SELECT id,status FROM owner_revenue_statements WHERE id=$1 FOR UPDATE', [req.params.statementId])).rows[0]
      if (!statement) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Relevé introuvable.' }) }
      if (statement.status !== 'draft') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Un relevé validé ou payé ne peut pas être supprimé. Seuls les brouillons sont supprimables.' }) }
      await client.query('DELETE FROM owner_revenue_statements WHERE id=$1', [statement.id])
      await client.query('COMMIT')
      res.json({ deleted: statement.id })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.post('/api/admin/billing/statements/generate', auth, admin, route(async (req, res) => {
    const input = z.object({ periodStart: date, periodEnd: date, ownerId: z.string().uuid().optional() }).parse(req.body)
    const leases = (await pool.query(`SELECT l.*, li.id AS joined_listing_id FROM commercial_leases l JOIN listings li ON li.id=l.listing_id WHERE ($1::uuid IS NULL OR l.owner_id=$1) AND l.starts_on <= $3::date AND (l.ends_on IS NULL OR l.ends_on >= $2::date)`, [input.ownerId ?? null, input.periodStart, input.periodEnd])).rows
    const created = []
    for (const lease of leases) {
      const totals = (await pool.query(`SELECT COALESCE(sum(CASE WHEN il.category='lodging' THEN il.subtotal_excl_vat_cents ELSE 0 END),0)::int AS lodging, COALESCE(sum(CASE WHEN il.category='annex' THEN il.subtotal_excl_vat_cents ELSE 0 END),0)::int AS annex, COALESCE(sum(il.vat_cents),0)::int AS vat, COALESCE(sum(CASE WHEN il.category='tourist_tax' THEN il.total_cents ELSE 0 END),0)::int AS tourist_tax FROM billing_invoice_lines il JOIN billing_invoices i ON i.id=il.invoice_id JOIN reservations r ON r.id=i.reservation_id WHERE i.status='issued' AND r.listing_id=$1 AND i.issued_at >= $2::date AND i.issued_at < ($3::date + 1)`, [lease.listing_id, input.periodStart, input.periodEnd])).rows[0]
      const operating = Number(totals.lodging) + Number(totals.annex)
      const vatByCategory=(await pool.query(`SELECT il.category,COALESCE(sum(il.vat_cents),0)::int AS vat FROM billing_invoice_lines il JOIN billing_invoices i ON i.id=il.invoice_id JOIN reservations r ON r.id=i.reservation_id WHERE i.status='issued' AND i.invoice_type<>'credit' AND r.listing_id=$1 AND i.issued_at >= $2::date AND i.issued_at < ($3::date + 1) GROUP BY il.category`,[lease.listing_id,input.periodStart,input.periodEnd])).rows
      const rent=calculateVariableRent({lodgingHt:Number(totals.lodging),annexHt:Number(totals.annex),lodgingVat:vatByCategory.find(r=>r.category==='lodging')?.vat||0,annexVat:vatByCategory.find(r=>r.category==='annex')?.vat||0},lease)
      const result = await pool.query(`INSERT INTO owner_revenue_statements (owner_id, period_start, period_end, lodging_revenue_excl_vat_cents, annex_revenue_excl_vat_cents, vat_cents, tourist_tax_cents, operating_revenue_excl_vat_cents, variable_rent_cents, lease_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (owner_id, period_start, period_end) DO UPDATE SET lodging_revenue_excl_vat_cents=EXCLUDED.lodging_revenue_excl_vat_cents, annex_revenue_excl_vat_cents=EXCLUDED.annex_revenue_excl_vat_cents, vat_cents=EXCLUDED.vat_cents, tourist_tax_cents=EXCLUDED.tourist_tax_cents, operating_revenue_excl_vat_cents=EXCLUDED.operating_revenue_excl_vat_cents, variable_rent_cents=EXCLUDED.variable_rent_cents, lease_id=EXCLUDED.lease_id RETURNING *`, [lease.owner_id, input.periodStart, input.periodEnd, totals.lodging, totals.annex, totals.vat, totals.tourist_tax, operating, rent, lease.id, req.userId])
      created.push(result.rows[0])
    }
    res.status(201).json({ statements: created })
  }))
}
