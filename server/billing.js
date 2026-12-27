import { z } from 'zod'
import { pool } from './db.js'
import { attachmentsSchema, prepareAttachments } from './attachments.js'

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const billingDate = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
const legalEntity = z.object({ legalName: z.string().trim().min(2).max(160), tradingName: z.string().trim().min(1).max(120).default('FoyalStays'), legalForm: z.string().trim().min(1).max(80).default('SAS'), registrationNumber: z.string().trim().min(1).max(80), vatNumber: z.string().trim().max(80).nullable().optional(), addressLine: z.string().trim().min(1).max(240), postalCode: z.string().trim().min(1).max(20), city: z.string().trim().min(1).max(120), country: z.string().trim().min(1).max(80).default('France'), vatRegime: z.enum(['normal', 'franchise', 'exempt']).default('normal'), vatDefaultRateBps: z.number().int().min(0).max(10000).default(0), invoicePrefix: z.string().trim().regex(/^[A-Z0-9]{2,8}$/).default('GIN'), validFrom: date })
const leaseInput = z.object({ listingId: z.string().uuid(), contractReference: z.string().trim().min(1).max(160), signedOn: date.nullable().optional(), startsOn: date, endsOn: date.nullable().optional(), variableRentBps: z.number().int().min(0).max(10000), rentBase: z.enum(['lodging_excluding_vat', 'lodging_including_vat', 'operating_revenue_excluding_vat', 'operating_revenue_including_vat']), notes: z.string().trim().max(5000).default('') })
const lineInput = z.object({ category: z.enum(['lodging', 'annex', 'vat', 'tourist_tax']), description: z.string().trim().min(1).max(500), quantity: z.number().positive().max(100000).default(1), unitAmountExclVatCents: z.number().int().min(0), subtotalExclVatCents: z.number().int().min(0), vatRateBps: z.number().int().min(0).max(10000).default(0), vatCents: z.number().int().min(0).default(0), totalCents: z.number().int().min(0), metadata: z.record(z.string(), z.unknown()).default({}) })
const invoiceInput = z.object({ invoiceType: z.enum(['deposit', 'final', 'credit']), status: z.enum(['draft', 'issued']).default('draft'), reservationId: z.string().uuid().nullable().optional(), originalInvoiceId: z.string().uuid().nullable().optional(), customer: z.record(z.string(), z.unknown()), lines: z.array(lineInput).min(1).max(100) })

async function currentEntity(onDate = new Date().toISOString().slice(0, 10)) {
  return (await pool.query(`SELECT * FROM billing_legal_entity_versions WHERE valid_from <= $1 AND (valid_to IS NULL OR valid_to >= $1) ORDER BY valid_from DESC, version_no DESC LIMIT 1`, [onDate])).rows[0] || null
}

function entitySnapshot(row) {
  if (!row) return null
  return { legalName: row.legal_name, tradingName: row.trading_name, legalForm: row.legal_form, registrationNumber: row.registration_number, vatNumber: row.vat_number, addressLine: row.address_line, postalCode: row.postal_code, city: row.city, country: row.country, vatRegime: row.vat_regime, vatDefaultRateBps: row.vat_default_rate_bps, versionNo: row.version_no, validFrom: row.valid_from }
}

function invoiceNumber(prefix, sequence) { return `${prefix}-${new Date().getUTCFullYear()}-${String(sequence).padStart(6, '0')}` }

export function registerBillingRoutes(app, auth, admin, route) {
  app.get('/api/admin/billing/overview', auth, admin, route(async (_req, res) => {
    const [entity, versions, leases, invoices, statements, reservations] = await Promise.all([
      currentEntity(),
      pool.query('SELECT * FROM billing_legal_entity_versions ORDER BY valid_from DESC, version_no DESC LIMIT 50'),
      pool.query(`SELECT l.*, li.title AS listing_title, u.full_name AS owner_name,
        COALESCE((SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'mime', a.mime, 'size', a.size) ORDER BY a.name)
          FROM commercial_lease_attachments cla JOIN scheduled_attachments a ON a.id=cla.attachment_id
          WHERE cla.lease_id=l.id), '[]'::json) AS contract_documents
        FROM commercial_leases l JOIN listings li ON li.id=l.listing_id JOIN users u ON u.id=l.owner_id ORDER BY l.updated_at DESC LIMIT 500`),
      pool.query(`SELECT id, invoice_number, invoice_type, status, reservation_id, total_cents, issued_at, created_at FROM billing_invoices ORDER BY created_at DESC LIMIT 100`),
      pool.query(`SELECT s.*, u.full_name AS owner_name FROM owner_revenue_statements s JOIN users u ON u.id=s.owner_id ORDER BY period_start DESC, created_at DESC LIMIT 100`),
      pool.query(`SELECT r.id, r.check_in, r.check_out, r.status, guest.full_name AS guest_name, l.title FROM reservations r JOIN users guest ON guest.id=r.guest_id JOIN listings l ON l.id=r.listing_id ORDER BY r.created_at DESC LIMIT 200`),
    ])
    res.json({ entity: entitySnapshot(entity), versions: versions.rows, leases: leases.rows, invoices: invoices.rows, statements: statements.rows, reservations: reservations.rows, capabilities: { automaticOwnerPayouts: false, manualOwnerPayouts: false, reason: 'Les reversements restent désactivés tant que chaque bail n’est pas validé juridiquement, comptablement et bancairement.' } })
  }))

  app.post('/api/admin/billing/legal-entities', auth, admin, route(async (req, res) => {
    const data = legalEntity.parse(req.body)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const previous = await client.query('SELECT id, valid_from FROM billing_legal_entity_versions WHERE valid_to IS NULL ORDER BY version_no DESC LIMIT 1 FOR UPDATE')
      if (previous.rows[0] && data.validFrom <= String(previous.rows[0].valid_from).slice(0, 10)) return res.status(409).json({ error: 'La nouvelle version légale doit prendre effet après la version actuelle.' })
      if (previous.rows[0]) await client.query('UPDATE billing_legal_entity_versions SET valid_to = ($1::date - 1) WHERE id = $2', [data.validFrom, previous.rows[0].id])
      const result = await client.query(`INSERT INTO billing_legal_entity_versions (version_no, legal_name, trading_name, legal_form, registration_number, vat_number, address_line, postal_code, city, country, vat_regime, vat_default_rate_bps, invoice_prefix, valid_from, created_by)
        SELECT COALESCE(max(version_no), 0) + 1, $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM billing_legal_entity_versions RETURNING *`, [data.legalName, data.tradingName, data.legalForm, data.registrationNumber, data.vatNumber ?? null, data.addressLine, data.postalCode, data.city, data.country, data.vatRegime, data.vatDefaultRateBps, data.invoicePrefix, data.validFrom, req.userId])
      await client.query('COMMIT'); res.status(201).json({ entity: entitySnapshot(result.rows[0]) })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.patch('/api/admin/billing/legal-entities/current', auth, admin, route(async (req, res) => {
    const data = legalEntity.parse(req.body)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = (await client.query('SELECT * FROM billing_legal_entity_versions WHERE valid_to IS NULL ORDER BY version_no DESC LIMIT 1 FOR UPDATE')).rows[0]
      if (!current) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Aucune identité légale active.' }) }
      const issuedInvoices = await client.query(`SELECT 1 FROM billing_invoices WHERE status='issued' AND issuer_snapshot->>'versionNo'=$1 LIMIT 1`, [String(current.version_no)])
      if (!issuedInvoices.rowCount) {
        const updated = await client.query(`UPDATE billing_legal_entity_versions SET legal_name=$2,trading_name=$3,legal_form=$4,registration_number=$5,vat_number=$6,address_line=$7,postal_code=$8,city=$9,country=$10,vat_regime=$11,vat_default_rate_bps=$12,invoice_prefix=$13 WHERE id=$1 RETURNING *`, [current.id, data.legalName, data.tradingName, data.legalForm, data.registrationNumber, data.vatNumber ?? null, data.addressLine, data.postalCode, data.city, data.country, data.vatRegime, data.vatDefaultRateBps, data.invoicePrefix])
        await client.query('COMMIT'); return res.json({ entity: entitySnapshot(updated.rows[0]), mode: 'updated' })
      }
      const currentFrom = billingDate(current.valid_from); const requestedFrom = data.validFrom > currentFrom ? data.validFrom : new Date(`${currentFrom}T12:00:00Z`); if (requestedFrom instanceof Date) requestedFrom.setUTCDate(requestedFrom.getUTCDate() + 1); const effectiveFrom = requestedFrom instanceof Date ? requestedFrom.toISOString().slice(0, 10) : requestedFrom
      await client.query('UPDATE billing_legal_entity_versions SET valid_to=($1::date - 1) WHERE id=$2', [effectiveFrom, current.id])
      const version = await client.query(`INSERT INTO billing_legal_entity_versions (version_no,legal_name,trading_name,legal_form,registration_number,vat_number,address_line,postal_code,city,country,vat_regime,vat_default_rate_bps,invoice_prefix,valid_from,created_by)
        SELECT COALESCE(max(version_no),0)+1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 FROM billing_legal_entity_versions RETURNING *`, [data.legalName, data.tradingName, data.legalForm, data.registrationNumber, data.vatNumber ?? null, data.addressLine, data.postalCode, data.city, data.country, data.vatRegime, data.vatDefaultRateBps, data.invoicePrefix, effectiveFrom, req.userId])
      await client.query('COMMIT'); res.json({ entity: entitySnapshot(version.rows[0]), mode: 'new_version' })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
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

  app.post('/api/admin/billing/statements/generate', auth, admin, route(async (req, res) => {
    const input = z.object({ periodStart: date, periodEnd: date, ownerId: z.string().uuid().optional() }).parse(req.body)
    const leases = (await pool.query(`SELECT l.*, li.id AS joined_listing_id FROM commercial_leases l JOIN listings li ON li.id=l.listing_id WHERE ($1::uuid IS NULL OR l.owner_id=$1) AND l.starts_on <= $3::date AND (l.ends_on IS NULL OR l.ends_on >= $2::date)`, [input.ownerId ?? null, input.periodStart, input.periodEnd])).rows
    const created = []
    for (const lease of leases) {
      const totals = (await pool.query(`SELECT COALESCE(sum(CASE WHEN il.category='lodging' THEN il.subtotal_excl_vat_cents ELSE 0 END),0)::int AS lodging, COALESCE(sum(CASE WHEN il.category='annex' THEN il.subtotal_excl_vat_cents ELSE 0 END),0)::int AS annex, COALESCE(sum(il.vat_cents),0)::int AS vat, COALESCE(sum(CASE WHEN il.category='tourist_tax' THEN il.total_cents ELSE 0 END),0)::int AS tourist_tax FROM billing_invoice_lines il JOIN billing_invoices i ON i.id=il.invoice_id JOIN reservations r ON r.id=i.reservation_id WHERE i.status='issued' AND r.listing_id=$1 AND i.issued_at >= $2::date AND i.issued_at < ($3::date + 1)`, [lease.listing_id, input.periodStart, input.periodEnd])).rows[0]
      const operating = Number(totals.lodging) + Number(totals.annex); const base = lease.rent_base.includes('lodging') ? Number(totals.lodging) : operating; const rent = Math.round(base * Number(lease.variable_rent_bps) / 10000)
      const result = await pool.query(`INSERT INTO owner_revenue_statements (owner_id, period_start, period_end, lodging_revenue_excl_vat_cents, annex_revenue_excl_vat_cents, vat_cents, tourist_tax_cents, operating_revenue_excl_vat_cents, variable_rent_cents, lease_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (owner_id, period_start, period_end) DO UPDATE SET lodging_revenue_excl_vat_cents=EXCLUDED.lodging_revenue_excl_vat_cents, annex_revenue_excl_vat_cents=EXCLUDED.annex_revenue_excl_vat_cents, vat_cents=EXCLUDED.vat_cents, tourist_tax_cents=EXCLUDED.tourist_tax_cents, operating_revenue_excl_vat_cents=EXCLUDED.operating_revenue_excl_vat_cents, variable_rent_cents=EXCLUDED.variable_rent_cents, lease_id=EXCLUDED.lease_id RETURNING *`, [lease.owner_id, input.periodStart, input.periodEnd, totals.lodging, totals.annex, totals.vat, totals.tourist_tax, operating, rent, lease.id, req.userId])
      created.push(result.rows[0])
    }
    res.status(201).json({ statements: created })
  }))
}
