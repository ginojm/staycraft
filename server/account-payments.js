import { z } from 'zod'
import { pool } from './db.js'
import { enableStripePayments, stripeMode } from './config.js'
import { encryptPaymentData } from './secure-payment-data.js'
import { syncLeaseValidations } from './lease-validation.js'

const appBaseUrl = process.env.APP_BASE_URL || 'http://localhost:5173'

async function ensureStripeCustomer(userId, stripe) {
  const existing = (await pool.query('SELECT stripe_customer_id FROM stripe_customers WHERE user_id=$1', [userId])).rows[0]
  if (existing) return existing.stripe_customer_id
  const user = (await pool.query('SELECT email, full_name FROM users WHERE id=$1', [userId])).rows[0]
  if (!user) throw new Error('Compte introuvable.')
  const customer = await stripe.customers.create({ email: user.email, name: user.full_name, metadata: { staycraftUserId: userId } }, { idempotencyKey: `customer:${userId}` })
  const inserted = await pool.query(`INSERT INTO stripe_customers (user_id,stripe_customer_id) VALUES ($1,$2)
    ON CONFLICT (user_id) DO UPDATE SET stripe_customer_id=EXCLUDED.stripe_customer_id,updated_at=now() RETURNING stripe_customer_id`, [userId, customer.id])
  return inserted.rows[0].stripe_customer_id
}

function methodFromRow(row) {
  return { id: row.id, type: row.type, brand: row.brand, last4: row.last4, expMonth: row.exp_month, expYear: row.exp_year, isDefault: row.is_default, status: row.status, cardholderName: row.cardholder_name, billingPostalCode: row.billing_postal_code, billingCountry: row.billing_country }
}

function payoutMethodFromRow(row) {
  return { id: row.id, holderName: row.holder_name, ibanLast4: row.iban_last4, bicLast4: row.bic_last4, bankCountry: row.bank_country, isDefault: row.is_default, status: row.status }
}

function normalizeIban(value) {
  return String(value || '').replace(/\s+/g, '').toUpperCase()
}

function isValidIban(value) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value)) return false
  const rearranged = `${value.slice(4)}${value.slice(0, 4)}`
  let remainder = 0
  for (const char of rearranged) {
    const digits = /[A-Z]/.test(char) ? String(char.charCodeAt(0) - 55) : char
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97
  }
  return remainder === 1
}

export async function completeStripeSetup(session, dependencies = {}) {
  const paymentPool = dependencies.pool || pool
  const stripe = dependencies.stripe
  if (!stripe || session.mode !== 'setup' || !session.metadata?.userId) return false
  const setupIntentId = typeof session.setup_intent === 'string' ? session.setup_intent : session.setup_intent?.id
  if (!setupIntentId) return false
  const setupIntent = await stripe.setupIntents.retrieve(setupIntentId)
  if (setupIntent.status !== 'succeeded') return false
  const paymentMethodId = typeof setupIntent.payment_method === 'string' ? setupIntent.payment_method : setupIntent.payment_method?.id
  const customerId = typeof setupIntent.customer === 'string' ? setupIntent.customer : setupIntent.customer?.id
  if (!paymentMethodId || !customerId) return false
  const method = await stripe.paymentMethods.retrieve(paymentMethodId)
  const details = method.card || method.sepa_debit || {}
  const client = await paymentPool.connect()
  try {
    await client.query('BEGIN')
    await client.query(`INSERT INTO stripe_customers (user_id,stripe_customer_id) VALUES ($1,$2)
      ON CONFLICT (user_id) DO UPDATE SET stripe_customer_id=EXCLUDED.stripe_customer_id,updated_at=now()`, [session.metadata.userId, customerId])
    const hasMethod = await client.query("SELECT 1 FROM account_payment_methods WHERE user_id=$1 AND status='active'", [session.metadata.userId])
    const inserted = await client.query(`INSERT INTO account_payment_methods
      (user_id,stripe_payment_method_id,type,brand,last4,exp_month,exp_year,is_default)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (stripe_payment_method_id) DO UPDATE SET type=EXCLUDED.type,brand=EXCLUDED.brand,last4=EXCLUDED.last4,exp_month=EXCLUDED.exp_month,exp_year=EXCLUDED.exp_year,status='active',updated_at=now()
      RETURNING *`, [session.metadata.userId, paymentMethodId, method.type, details.brand || method.type, details.last4 || null, details.exp_month || null, details.exp_year || null, hasMethod.rowCount === 0])
    await client.query('COMMIT')
    return inserted.rows[0]
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}

export function registerAccountPaymentRoutes(app, auth, route, getStripe) {
  app.get('/api/account/payments', auth, route(async (req, res) => {
    const [methods, payments, payouts, bankAccounts] = await Promise.all([
      pool.query("SELECT * FROM account_payment_methods WHERE user_id=$1 AND status='active' ORDER BY is_default DESC, created_at DESC", [req.userId]),
      pool.query(`SELECT p.id,p.amount,p.currency,p.status,p.created_at,p.provider_payment_id,r.check_in,r.check_out,l.title,
        COALESCE(json_agg(json_build_object('id',pr.id,'amount',pr.amount,'status',pr.status,'reason',pr.reason) ORDER BY pr.created_at) FILTER (WHERE pr.id IS NOT NULL),'[]') AS refunds
        FROM payment_transactions p JOIN reservations r ON r.id=p.reservation_id JOIN listings l ON l.id=r.listing_id
        LEFT JOIN payment_refunds pr ON pr.payment_id=p.id WHERE r.guest_id=$1 GROUP BY p.id,r.check_in,r.check_out,l.title ORDER BY p.created_at DESC LIMIT 100`, [req.userId]),
      pool.query(`SELECT v.id,v.received_on AS date,v.amount_cents / 100.0 AS amount,v.bank_reference AS reference,'paid' AS status,l.title FROM financial_payout_reconciliations v JOIN reservations r ON r.id=v.reservation_id JOIN listings l ON l.id=r.listing_id WHERE v.owner_id=$1
        UNION ALL SELECT s.id,s.period_end AS date,s.variable_rent_cents / 100.0 AS amount,('releve-' || s.id::text) AS reference,'statement_not_payment' AS status,li.title
        FROM owner_revenue_statements s JOIN commercial_leases cl ON cl.id=s.lease_id JOIN listings li ON li.id=cl.listing_id WHERE s.owner_id=$1 ORDER BY date DESC LIMIT 100`, [req.userId]),
      pool.query("SELECT * FROM account_payout_methods WHERE user_id=$1 AND status='active' ORDER BY is_default DESC, created_at DESC", [req.userId]),
    ])
    res.json({ enabled: true, methods: methods.rows.map(methodFromRow), payments: payments.rows, payouts: payouts.rows, bankAccounts: bankAccounts.rows.map(payoutMethodFromRow) })
  }))

  app.post('/api/account/payments/methods', auth, route(async (req, res) => {
    const data = z.object({ cardholderName: z.string().trim().min(2).max(120), brand: z.enum(['visa', 'mastercard', 'amex', 'discover', 'other']), last4: z.string().regex(/^\d{4}$/), expMonth: z.number().int().min(1).max(12), expYear: z.number().int().min(new Date().getUTCFullYear()).max(new Date().getUTCFullYear() + 30), billingPostalCode: z.string().trim().min(2).max(20), billingCountry: z.string().trim().length(2).transform((value) => value.toUpperCase()) }).strict().parse(req.body)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const active = await client.query("SELECT 1 FROM account_payment_methods WHERE user_id=$1 AND status='active'", [req.userId])
      const result = await client.query(`INSERT INTO account_payment_methods
        (user_id,stripe_payment_method_id,source,type,brand,last4,exp_month,exp_year,is_default,cardholder_name,billing_postal_code,billing_country)
        VALUES ($1,NULL,'local','card',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [req.userId, data.brand, data.last4, data.expMonth, data.expYear, active.rowCount === 0, data.cardholderName, data.billingPostalCode, data.billingCountry])
      await client.query('COMMIT')
      res.status(201).json({ method: methodFromRow(result.rows[0]) })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.post('/api/account/payout-methods', auth, route(async (req, res) => {
    const data = z.object({ holderName: z.string().trim().min(2).max(160), iban: z.string().min(15).max(34), bic: z.string().trim().toUpperCase().regex(/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/), bankCountry: z.string().trim().toUpperCase().length(2) }).strict().parse(req.body)
    const iban = normalizeIban(data.iban)
    if (!isValidIban(iban)) return res.status(400).json({ error: 'IBAN invalide.' })
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const active = await client.query("SELECT 1 FROM account_payout_methods WHERE user_id=$1 AND status='active'", [req.userId])
      const result = await client.query(`INSERT INTO account_payout_methods
        (user_id,holder_name,iban_ciphertext,bic_ciphertext,iban_last4,bic_last4,bank_country,is_default)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`, [req.userId, data.holderName, encryptPaymentData(iban), encryptPaymentData(data.bic), iban.slice(-4), data.bic.slice(-4), data.bankCountry, active.rowCount === 0])
      await client.query('COMMIT')
      await syncLeaseValidations(req.userId)
      res.status(201).json({ bankAccount: payoutMethodFromRow(result.rows[0]) })
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }))

  app.patch('/api/account/payout-methods/:methodId/default', auth, route(async (req, res) => {
    const method = (await pool.query("SELECT * FROM account_payout_methods WHERE id=$1 AND user_id=$2 AND status='active'", [req.params.methodId, req.userId])).rows[0]
    if (!method) return res.status(404).json({ error: 'Compte bancaire introuvable.' })
    await pool.query('UPDATE account_payout_methods SET is_default=false,updated_at=now() WHERE user_id=$1', [req.userId])
    const updated = await pool.query('UPDATE account_payout_methods SET is_default=true,updated_at=now() WHERE id=$1 RETURNING *', [method.id])
    res.json({ bankAccount: payoutMethodFromRow(updated.rows[0]) })
  }))

  app.delete('/api/account/payout-methods/:methodId', auth, route(async (req, res) => {
    const result = await pool.query("UPDATE account_payout_methods SET status='detached',is_default=false,updated_at=now() WHERE id=$1 AND user_id=$2 AND status='active' RETURNING id", [req.params.methodId, req.userId])
    if (!result.rowCount) return res.status(404).json({ error: 'Compte bancaire introuvable.' })
    await syncLeaseValidations(req.userId)
    res.status(204).end()
  }))

  app.post('/api/account/payments/setup-session', auth, route(async (req, res) => {
    const stripe = getStripe()
    if (!stripe || !enableStripePayments || stripeMode === 'disabled') return res.status(503).json({ error: 'Les paiements Stripe ne sont pas configurés dans cet environnement.' })
    try {
      const customer = await ensureStripeCustomer(req.userId, stripe)
      const session = await stripe.checkout.sessions.create({ mode: 'setup', ui_mode: 'embedded_page', locale: 'fr', customer, customer_update: { name: 'auto', address: 'auto' }, billing_address_collection: 'required', return_url: `${appBaseUrl}/?payment_method=success`, metadata: { userId: req.userId } })
      if (!session.client_secret) return res.status(502).json({ error: 'Stripe n’a pas retourné de session de paiement sécurisée.' })
      res.json({ clientSecret: session.client_secret })
    } catch (error) {
      console.error('[Payments] Stripe setup session failed', { code: error.code ?? 'stripe_setup_error', type: error.type ?? 'unknown', param: error.param ?? null, message: error.message })
      res.status(502).json({ error: 'Stripe n’a pas pu ouvrir le formulaire de paiement.' })
    }
  }))

  app.patch('/api/account/payments/methods/:methodId/default', auth, route(async (req, res) => {
    const method = (await pool.query("SELECT * FROM account_payment_methods WHERE id=$1 AND user_id=$2 AND status='active'", [req.params.methodId, req.userId])).rows[0]
    if (!method) return res.status(404).json({ error: 'Mode de paiement introuvable.' })
    await pool.query('UPDATE account_payment_methods SET is_default=false,updated_at=now() WHERE user_id=$1', [req.userId])
    const updated = await pool.query('UPDATE account_payment_methods SET is_default=true,updated_at=now() WHERE id=$1 RETURNING *', [method.id])
    res.json({ method: methodFromRow(updated.rows[0]) })
  }))

  app.delete('/api/account/payments/methods/:methodId', auth, route(async (req, res) => {
    const stripe = getStripe()
    const method = (await pool.query("SELECT * FROM account_payment_methods WHERE id=$1 AND user_id=$2 AND status='active'", [req.params.methodId, req.userId])).rows[0]
    if (!method) return res.status(404).json({ error: 'Mode de paiement introuvable.' })
    if (stripe && method.stripe_payment_method_id) await stripe.paymentMethods.detach(method.stripe_payment_method_id)
    await pool.query("UPDATE account_payment_methods SET status='detached',is_default=false,updated_at=now() WHERE id=$1", [method.id])
    res.status(204).end()
  }))
}
