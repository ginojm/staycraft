import { createHash, randomBytes } from 'node:crypto'
import { pool } from './db.js'
import { renderInvoicePdf } from './invoice-pdf.js'

const appBaseUrl = process.env.APP_BASE_URL || 'http://localhost:5173'

function snapshotEntity(row) {
  return { ...(row.legal_details || {}), legalName: row.legal_name, tradingName: row.trading_name, legalForm: row.legal_form, registrationNumber: row.registration_number, vatNumber: row.vat_number, addressLine: row.address_line, postalCode: row.postal_code, city: row.city, country: row.country, vatRegime: row.vat_regime, vatDefaultRateBps: row.vat_default_rate_bps, versionNo: row.version_no, validFrom: row.valid_from }
}
function invoiceNumber(prefix, sequence) { return `${prefix}-${new Date().getUTCFullYear()}-${String(sequence).padStart(6, '0')}` }
function hashToken(token) { return createHash('sha256').update(token).digest('hex') }
function dateLabel(value) { return new Date(`${String(value).slice(0, 10)}T12:00:00Z`).toLocaleDateString('fr-FR') }
function amount(value) { return `${(Number(value) / 100).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €` }

export async function ensureFinalInvoiceForReservation(client, reservationId, createdBy) {
  const reservationLock = (await client.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [reservationId])).rows[0]
  if (!reservationLock) return null
  const existing = (await client.query("SELECT id,invoice_number FROM billing_invoices WHERE reservation_id=$1 AND invoice_type='final' AND status='issued' ORDER BY created_at DESC LIMIT 1 FOR UPDATE", [reservationId])).rows[0]
  if (existing) return existing
  const entity = (await client.query('SELECT * FROM billing_legal_entity_versions WHERE valid_from <= CURRENT_DATE AND (valid_to IS NULL OR valid_to >= CURRENT_DATE) ORDER BY valid_from DESC, version_no DESC LIMIT 1')).rows[0]
  if (!entity) return null
  const reservation = (await client.query(`SELECT r.*, guest.full_name AS guest_name, guest.email AS guest_email, guest.address AS guest_address, l.title, l.city
    FROM reservations r JOIN users guest ON guest.id=r.guest_id JOIN listings l ON l.id=r.listing_id WHERE r.id=$1`, [reservationId])).rows[0]
  const snapshot = (await client.query('SELECT * FROM reservation_pricing_snapshots WHERE reservation_id=$1', [reservationId])).rows[0]
  if (!reservation || !snapshot) return null
  const rate = Number(snapshot.input?.billingVat?.rateBps ?? (entity.vat_regime === 'normal' ? entity.vat_default_rate_bps : 0)); const lines = []
  const addLine = (category, description, rawAmount) => { if (Number(rawAmount) > 0) { const subtotal = snapshot.input?.billingVat?.addedToTotal ? Number(rawAmount) : Math.round(Number(rawAmount) * 10000 / (10000 + rate)); const vatCents = snapshot.input?.billingVat?.addedToTotal ? Math.round(subtotal * rate / 10000) : Number(rawAmount) - subtotal; lines.push({ category, description, quantity: 1, unitAmountExclVatCents: subtotal, subtotalExclVatCents: subtotal, vatRateBps: rate, vatCents, totalCents: subtotal + vatCents, metadata: { reservationId } }) } }
  addLine('lodging', `Hébergement · ${reservation.title}`, Number(snapshot.gross_lodging_cents) - Number(snapshot.discounts_cents))
  addLine('annex', 'Frais annexes et prestations', Number(snapshot.addons_cents) + Number(snapshot.cleaning_cents) + Number(snapshot.linen_cents) + Number(snapshot.service_fee_cents))
  if (Number(snapshot.tourist_tax_cents) > 0) lines.push({ category: 'tourist_tax', description: 'Taxe de séjour', quantity: 1, unitAmountExclVatCents: Number(snapshot.tourist_tax_cents), subtotalExclVatCents: Number(snapshot.tourist_tax_cents), vatRateBps: 0, vatCents: 0, totalCents: Number(snapshot.tourist_tax_cents), metadata: { taxRuleId: snapshot.tax_rule_id } })
  const sequence = await client.query('UPDATE billing_invoice_sequences SET next_value=next_value+1, updated_at=now() WHERE id=true RETURNING next_value-1 AS value')
  const number = invoiceNumber(entity.invoice_prefix, sequence.rows[0].value); const subtotal = lines.reduce((sum, line) => sum + line.subtotalExclVatCents, 0); const vat = lines.reduce((sum, line) => sum + line.vatCents, 0); const touristTax = lines.filter((line) => line.category === 'tourist_tax').reduce((sum, line) => sum + line.totalCents, 0); const total = lines.reduce((sum, line) => sum + line.totalCents, 0)
  const customer = { name: reservation.guest_name, email: reservation.guest_email, address: reservation.guest_address, reservationId, checkIn: String(reservation.check_in).slice(0, 10), checkOut: String(reservation.check_out).slice(0, 10), listingTitle: reservation.title, city: reservation.city }
  const inserted = await client.query(`INSERT INTO billing_invoices (invoice_number,invoice_type,status,reservation_id,issuer_snapshot,customer_snapshot,subtotal_excl_vat_cents,vat_cents,tourist_tax_cents,total_cents,issued_at,created_by)
    VALUES ($1,'final','issued',$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,now(),$9) RETURNING id,invoice_number`, [number, reservationId, JSON.stringify(snapshotEntity(entity)), JSON.stringify(customer), subtotal, vat, touristTax, total, createdBy])
  for (const line of lines) await client.query(`INSERT INTO billing_invoice_lines (invoice_id,category,description,quantity,unit_amount_excl_vat_cents,subtotal_excl_vat_cents,vat_rate_bps,vat_cents,total_cents,metadata)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`, [inserted.rows[0].id, line.category, line.description, line.quantity, line.unitAmountExclVatCents, line.subtotalExclVatCents, line.vatRateBps, line.vatCents, line.totalCents, JSON.stringify(line.metadata)])
  return inserted.rows[0]
}

export async function createInvoiceAccessUrl(client, invoiceId) {
  const token = randomBytes(32).toString('base64url')
  await client.query("INSERT INTO billing_invoice_access_tokens (invoice_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '180 days')", [invoiceId, hashToken(token)])
  return `${appBaseUrl}/api/invoices/${invoiceId}?token=${encodeURIComponent(token)}`
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]))

export function registerInvoiceAccessRoute(app, route) {
  app.get('/api/invoices/:invoiceId', route(async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : ''
    const invoice = (await pool.query(`SELECT i.*, t.expires_at FROM billing_invoices i JOIN billing_invoice_access_tokens t ON t.invoice_id=i.id
      WHERE i.id=$1 AND t.token_hash=$2 AND t.expires_at > now() AND i.status='issued'`, [req.params.invoiceId, hashToken(token)])).rows[0]
    if (!invoice) return res.status(404).send('Facture introuvable ou lien expiré.')
    await pool.query('UPDATE billing_invoice_access_tokens SET last_used_at=now() WHERE token_hash=$1', [hashToken(token)])
    const lines = (await pool.query('SELECT * FROM billing_invoice_lines WHERE invoice_id=$1 ORDER BY id', [invoice.id])).rows
    const reservation = invoice.reservation_id ? (await pool.query(`SELECT r.check_in,r.check_out,r.guests,l.title,l.city FROM reservations r JOIN listings l ON l.id=r.listing_id WHERE r.id=$1`, [invoice.reservation_id])).rows[0] : null
    const pdf = renderInvoicePdf({ invoice, lines, reservation })
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${invoice.invoice_number}.pdf"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    return res.send(pdf)
    const issuer = invoice.issuer_snapshot || {}; const customer = invoice.customer_snapshot || {}; const lineHtml = lines.map((line) => `<tr><td>${escapeHtml(line.description)}</td><td>${Number(line.quantity).toLocaleString('fr-FR')}</td><td>${amount(line.unit_amount_excl_vat_cents)}</td><td>${amount(line.total_cents)}</td></tr>`).join('')
    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Facture ${escapeHtml(invoice.invoice_number)}</title><style>
      :root{font-family:Arial,Helvetica,sans-serif;color:#1f2933}body{margin:0;background:#f4f6f7}.sheet{width:min(900px,calc(100% - 32px));margin:28px auto;background:#fff;padding:44px 54px;box-sizing:border-box;box-shadow:0 2px 15px #17212b18}.top{display:flex;justify-content:space-between;gap:40px;border-bottom:3px solid #243b53;padding-bottom:24px}.brand{font-size:25px;font-weight:700;color:#243b53}.brand small{display:block;color:#66788a;font-size:11px;font-weight:400;margin-top:8px}.invoice-title{text-align:right}.invoice-title h1{margin:0;color:#243b53;font-size:28px}.muted{color:#66788a;line-height:1.55}.columns{display:grid;grid-template-columns:1fr 1fr;gap:42px;padding:26px 0;border-bottom:1px solid #dfe4e8}.label{margin-bottom:7px;color:#66788a;text-transform:uppercase;font-size:10px;font-weight:bold;letter-spacing:.08em}.columns strong{display:block;font-size:15px;margin-bottom:4px}.stay{padding:22px 0;border-bottom:1px solid #dfe4e8}.stay h2{margin:0 0 7px;color:#243b53;font-size:18px}.table{width:100%;border-collapse:collapse;margin-top:25px}.table th{background:#edf1f4;color:#405466;text-align:left;font-size:11px;text-transform:uppercase}.table th,.table td{padding:12px 10px;border-bottom:1px solid #dfe4e8}.table th:not(:first-child),.table td:not(:first-child){text-align:right}.summary{display:flex;justify-content:flex-end;margin-top:24px}.summary table{width:310px}.summary td{padding:6px 0}.summary td:last-child{text-align:right}.grand{border-top:2px solid #243b53;padding-top:12px;font-size:18px;font-weight:bold;color:#243b53}.footer{border-top:1px solid #dfe4e8;margin-top:38px;padding-top:18px;text-align:center;font-size:11px;color:#66788a}@media(max-width:650px){.sheet{padding:26px 20px}.top,.columns{display:block}.invoice-title{text-align:left;margin-top:22px}.columns>div+div{margin-top:20px}.table{font-size:11px}.table th,.table td{padding:8px 4px}}@media print{body{background:#fff}.sheet{width:100%;margin:0;box-shadow:none;padding:0}}
    </style></head><body><main class="sheet"><section class="top"><div class="brand">FoyalStays<small>${escapeHtml(issuer.legalName || 'GINOT-IMMO SAS')} · ${escapeHtml(issuer.legalForm || 'SAS')}<br>SIREN / RCS : ${escapeHtml(issuer.registrationNumber || '—')}<br>TVA intracommunautaire : ${escapeHtml(issuer.vatNumber || 'Non renseignée')}</small></div><div class="invoice-title"><h1>FACTURE</h1><p class="muted"><strong>${escapeHtml(invoice.invoice_number)}</strong><br>Émise le ${dateLabel(invoice.issued_at)}</p></div></section><section class="columns"><div><div class="label">Émetteur</div><strong>${escapeHtml(issuer.legalName || '')}</strong><span class="muted">${escapeHtml(issuer.addressLine || '')}<br>${escapeHtml(issuer.postalCode || '')} ${escapeHtml(issuer.city || '')}<br>${escapeHtml(issuer.country || '')}</span></div><div><div class="label">Facturé à</div><strong>${escapeHtml(customer.name || '')}</strong><span class="muted">${escapeHtml(customer.email || '')}<br>${escapeHtml(customer.address || '')}</span></div></section><section class="stay"><div class="label">Séjour</div><h2>${escapeHtml(reservation?.title || 'Réservation StayCraft')}</h2><p class="muted">${escapeHtml(reservation?.city || '')}${reservation ? ` · du ${dateLabel(reservation.check_in)} au ${dateLabel(reservation.check_out)} · ${reservation.guests} voyageur${Number(reservation.guests) > 1 ? 's' : ''}` : ''}<br>Référence réservation : ${escapeHtml(customer.reservationId || invoice.reservation_id || '—')}</p></section><table class="table"><thead><tr><th>Description</th><th>Qté</th><th>Prix unitaire</th><th>Total</th></tr></thead><tbody>${lineHtml}</tbody></table><section class="summary"><table><tr><td>Sous-total HT</td><td>${amount(invoice.subtotal_excl_vat_cents)}</td></tr><tr><td>TVA</td><td>${amount(invoice.vat_cents)}</td></tr><tr><td>Taxe de séjour</td><td>${amount(invoice.tourist_tax_cents)}</td></tr><tr class="grand"><td>Total TTC</td><td>${amount(invoice.total_cents)}</td></tr></table></section><footer class="footer">${escapeHtml(issuer.legalName || 'GINOT-IMMO SAS')} · Enseigne commerciale : ${escapeHtml(issuer.tradingName || 'FoyalStays')}<br>Merci pour votre réservation.</footer></main></body></html>`
    res.set('Content-Type', 'text/html; charset=utf-8').send(html)
  }))
}
