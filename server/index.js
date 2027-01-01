import {registerHostBookings} from './host-bookings.js'
import 'dotenv/config'
import express from 'express'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import cookieParser from 'cookie-parser'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { OAuth2Client } from 'google-auth-library'
import Stripe from 'stripe'
import { pool } from './db.js'
import { registerScheduledMessages, runScheduledMessagesOnce } from './scheduled-messages.js'
import { registerPayouts } from './payouts.js'
import { registerFinancialRoutes } from './financial-routes.js'
import { registerCalendarRoutes } from './calendar-routes.js'
import { startCalendarWorker } from './calendar-sync.js'
import { availability, blockedPeriods, lockListing } from './calendar-availability.js'
import { sendBookingConfirmation, sendEmailVerification } from './mail.js'
import { createVerificationToken, hashVerificationToken, verificationResendCooldownSeconds, verificationTtlHours } from './email-verification.js'
import { stripeMode, enableStripePayments, trustedProxy, privilegedRoles, isStripeEventAllowed, calendarSync } from './config.js'
import { copyableListingFields, copyListingData, slugifyListingTitle } from './host-listing.js'
import { calculatePricingQuote, persistPricingSnapshot, recordPricingTransactions } from './pricing-engine.js'
import { registerPricingAdminRoutes } from './pricing-admin-routes.js'
import { registerBillingRoutes } from './billing.js'
import { completeStripeSetup, registerAccountPaymentRoutes } from './account-payments.js'
import { registerAccountTaxRoutes } from './account-taxes.js'
import { registerPayoutVerification } from './payout-verification.js'
import { sendPayoutVerificationNotice } from './mail.js'
import { createInvoiceAccessUrl, ensureFinalInvoiceForReservation, registerInvoiceAccessRoute } from './invoice-service.js'

const app = express()
export { app }

// Configuration du reverse proxy
if (trustedProxy) {
  app.set('trust proxy', trustedProxy)
  console.log('[StayCraft] Trusted reverse proxy configured')
}

const port = Number(process.env.API_PORT || 3001)
const jwtSecret = process.env.JWT_SECRET
const distDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const googleRedirectUri = process.env.GOOGLE_REDIRECT_URI
const googleOAuthClient = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && googleRedirectUri
  ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, googleRedirectUri)
  : null
const appBaseUrl = process.env.APP_BASE_URL || 'http://localhost:5173'
let stripe = null
let payoutVerificationService = null
let financialReportingService = null
let payoutVerificationNotice = sendPayoutVerificationNotice
export function setPayoutVerificationNotifierForTests(sender) {
  if(process.env.NODE_ENV!=='test')throw new Error('Test-only payout notification injection refused')
  payoutVerificationNotice=sender
}
let bookingConfirmation = sendBookingConfirmation

if (stripeMode !== 'disabled') stripe = new Stripe(process.env.STRIPE_SECRET_KEY)
export function setStripeClientForTests(client) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Test-only Stripe injection refused')
  stripe = client
}
export function setBookingConfirmationForTests(sender) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Test-only mail injection refused')
  bookingConfirmation = sender
}
console.log(`[StayCraft] Stripe mode: ${stripeMode}; payments ${enableStripePayments ? 'enabled' : 'disabled'}`)

const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET

if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be set to a random string of at least 32 characters.')
}

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      scriptSrc: ["'self'", 'https://js.stripe.com'],
      connectSrc: ["'self'", 'https://api.stripe.com', 'https://r.stripe.com'],
      frameSrc: ["'self'", 'blob:', 'https://js.stripe.com', 'https://checkout.stripe.com', 'https://hooks.stripe.com'],
      imgSrc: ["'self'", 'blob:', 'data:', 'https:'],
    },
  },
}))

const allowedCorsOrigins = new Set([
  'capacitor://localhost',
  'http://localhost',
  'https://localhost',
  process.env.APP_BASE_URL,
  process.env.PUBLIC_APP_URL,
].filter(Boolean))

app.use((req, res, next) => {
  const origin = req.headers.origin
  if (origin && allowedCorsOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    if (req.headers['access-control-request-private-network']) {
      res.setHeader('Access-Control-Allow-Private-Network', 'true')
    }
    res.setHeader('Vary', 'Origin')
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204)
  next()
})

app.use(cookieParser())
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)

app.get('/api/stripe/config', (_req, res) => {
  res.json({ publishableKey: enableStripePayments ? process.env.STRIPE_PUBLISHABLE_KEY : '' })
})

export async function completeStripeCheckout(session, dependencies = {}) {
  const paymentPool = dependencies.pool || pool
  const paymentStripe = dependencies.stripe || stripe
  const sendConfirmation = dependencies.sendConfirmation || bookingConfirmation
  let reservationId = session.metadata?.reservationId
  const draftId = session.metadata?.draftId
  if (session.payment_status !== 'paid') return
  if (!reservationId && !draftId) throw new Error(`Stripe paid session ${session.id} has no reservationId or draftId`)

  const priorCalendarRefund = await paymentPool.query('SELECT status, amount_cents, currency, payment_intent_id, draft_id, reservation_id FROM calendar_payment_reconciliations WHERE session_id = $1', [session.id])
  if (priorCalendarRefund.rows[0]?.status === 'refunded') {
    const recorded = priorCalendarRefund.rows[0]
    const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id
    if (Number(recorded.amount_cents) !== session.amount_total || recorded.currency.trim().toLowerCase() !== session.currency ||
        recorded.payment_intent_id !== intent || (recorded.draft_id && recorded.draft_id !== draftId) ||
        (recorded.reservation_id && reservationId && recorded.reservation_id !== reservationId)) throw new Error(`Stripe refunded session ${session.id} metadata mismatch`)
    return
  }

  const client = await paymentPool.connect()
  let emailData
  try {
    await client.query('BEGIN')
    // The same listing lock is taken by calendar imports and booking creation.
    const listingToLock = await client.query(`
      SELECT r.listing_id FROM payment_transactions p JOIN reservations r ON r.id = p.reservation_id
        WHERE p.provider = 'stripe' AND p.provider_payment_id = $1
      UNION ALL SELECT (payload->>'listingId')::uuid FROM checkout_drafts WHERE id = $2::uuid
      UNION ALL SELECT listing_id FROM reservations WHERE id = $3::uuid LIMIT 1`,
      [session.id, draftId || null, reservationId || null])
    if (listingToLock.rows[0]) await lockListing(client, listingToLock.rows[0].listing_id)
    const { rows: existingPayments } = await client.query(
      `SELECT reservation_id FROM payment_transactions
       WHERE provider = 'stripe' AND provider_payment_id = $1 AND status = 'paid'
       FOR UPDATE`,
      [session.id],
    )
    if (existingPayments[0]?.reservation_id) {
      if (reservationId && reservationId !== existingPayments[0].reservation_id) throw new Error(`Stripe reservation metadata mismatch for ${session.id}`)
      reservationId = existingPayments[0].reservation_id
    } else if (draftId) {
      const { rows: drafts } = await client.query('SELECT * FROM checkout_drafts WHERE id = $1 FOR UPDATE', [draftId])
      const draft = drafts[0]
      if (!draft) throw new Error(`Stripe payment ${session.id} has no checkout draft`)
      if (draft.stripe_session_id !== session.id) throw new Error(`Stripe checkout draft/session mismatch for ${session.id}`)
      const data = draft.payload
      const expectedDraftTotal = data.pricing?.totals?.travelerTotalCents ?? Math.round(data.total * 100)
      if (session.amount_total !== expectedDraftTotal || session.currency !== 'eur') throw new Error(`Stripe amount mismatch for draft ${draftId}`)
      reservationId = draft.reservation_id
      if (!reservationId) {
        const status = await availability(client, data.listingId, data.checkIn, data.checkOut)
        if (!status.available) {
          const error = new Error(`Stripe paid session ${session.id} has unavailable calendar dates`)
          error.code = 'CALENDAR_UNAVAILABLE'
          throw error
        }
        const result = await client.query(
          `INSERT INTO reservations (listing_id, guest_id, check_in, check_out, guests, price_per_night, service_fee, cleaning_fee, total_amount, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'confirmed') RETURNING id`,
          [data.listingId, draft.guest_id, data.checkIn, data.checkOut, data.guests, data.pricing ? Number(data.pricing.nightlyBreakdown[0]?.cents || 0) / 100 : data.price, data.pricing ? Number(data.pricing.totals.serviceFeeCents) / 100 : data.serviceFee, data.pricing ? Number(data.pricing.totals.cleaningCents) / 100 : data.cleaningFee, data.pricing ? Number(data.pricing.totals.travelerTotalCents) / 100 : data.total],
        )
        reservationId = result.rows[0].id
        for (const addon of (data.pricing?.addons || data.addons)) {
          await client.query(
            `INSERT INTO reservation_addons (reservation_id, addon_id, code_snapshot, name_snapshot, unit_price, quantity, line_total, billing_unit_snapshot)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [reservationId, addon.id, addon.code, addon.name, addon.unitCents !== undefined ? Number(addon.unitCents) / 100 : addon.price, addon.quantity, addon.lineTotalCents !== undefined ? Number(addon.lineTotalCents) / 100 : Math.round(addon.price * 100) * addon.quantity / 100, addon.priceUnit || addon.price_unit],
          )
        }
        if (data.pricing) await persistPricingSnapshot(client, reservationId, data.pricing)
        await client.query('UPDATE checkout_drafts SET reservation_id = $2 WHERE id = $1', [draftId, reservationId])
      }
    }
    const { rows } = await client.query(
      `SELECT r.id, r.guest_id, r.total_amount, r.status, r.check_in, r.check_out,
              r.guests, l.id AS listing_id, l.host_id, l.title
              , u.full_name AS guest_name, u.email
       FROM reservations r
       JOIN users u ON u.id = r.guest_id
       JOIN listings l ON l.id = r.listing_id
       WHERE r.id = $1 FOR UPDATE`,
      [reservationId],
    )
    const reservation = rows[0]
    if (!reservation) {
      await client.query('ROLLBACK')
      throw new Error(`Stripe paid session ${session.id} references missing reservation ${reservationId}`)
    }
    if (reservation.status === 'cancelled') {
      await client.query('ROLLBACK')
      throw new Error(`Stripe paid session ${session.id} references cancelled reservation ${reservationId}`)
    }

    const expectedAmount = Math.round(Number(reservation.total_amount) * 100)
    if (session.amount_total !== expectedAmount || session.currency !== 'eur') {
      await client.query('ROLLBACK')
      throw new Error(`Stripe amount mismatch for reservation ${reservationId}`)
    }

    if (!existingPayments[0]?.reservation_id) {
      const status = await availability(client, reservation.listing_id, dateOnly(reservation.check_in), dateOnly(reservation.check_out), { ignoreReservationId: reservation.id })
      if (!status.available) {
        const error = new Error(`Stripe paid session ${session.id} has unavailable calendar dates`)
        error.code = 'CALENDAR_UNAVAILABLE'
        throw error
      }
    }

    if (reservation.status === 'pending') {
      await client.query(
        `UPDATE reservations SET status = 'confirmed', expires_at = NULL
         WHERE id = $1 AND status = 'pending'`,
        [reservationId],
      )
    }
    const { rows: conversationRows } = await client.query(
      `INSERT INTO conversations (reservation_id, listing_id) VALUES ($1, $2)
       ON CONFLICT (reservation_id) WHERE reservation_id IS NOT NULL
       DO UPDATE SET reservation_id = EXCLUDED.reservation_id
       RETURNING id`,
      [reservation.id, reservation.listing_id],
    )
    const conversationId = conversationRows[0].id
    await client.query(
      `INSERT INTO conversation_participants (conversation_id, user_id)
       VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
      [conversationId, reservation.guest_id, reservation.host_id],
    )
    const confirmationBody = `Réservation confirmée · ${reservation.guests} voyageur${reservation.guests > 1 ? 's' : ''}, du ${formatConfirmationDate(reservation.check_in)} au ${formatConfirmationDate(reservation.check_out)}. Afficher la réservation`
    await client.query(
      `INSERT INTO messages (conversation_id, sender_id, body, status, is_system)
       SELECT $1, $2, $3, 'sent', true
       WHERE NOT EXISTS (
         SELECT 1 FROM messages
         WHERE conversation_id = $1 AND is_system
           AND body LIKE 'Réservation confirmée · %Afficher la réservation'
       )`,
      [conversationId, reservation.guest_id, confirmationBody],
    )
    await client.query(
      `INSERT INTO notifications (user_id, kind, payload)
       SELECT user_id, 'new_message', jsonb_build_object('conversationId', ($2::uuid)::text)
       FROM conversation_participants cp JOIN users recipient ON recipient.id = cp.user_id
       WHERE cp.conversation_id = $2::uuid
         AND (cp.user_id = $1::uuid OR (recipient.role = ANY($3::text[]) AND recipient.is_active AND recipient.email_verified_at IS NOT NULL))`,
      [reservation.host_id, conversationId, [...privilegedRoles]],
    )
    const { rows: paymentRows } = await client.query(
      `INSERT INTO payment_transactions
        (reservation_id, amount, currency, provider, provider_payment_id, idempotency_key, status, metadata,confirmed_at,confirmation_source)
       VALUES ($1, $2, 'EUR', 'stripe', $3, $4, 'paid', $5::jsonb,now(),'provider_confirmation_received')
       ON CONFLICT (idempotency_key) DO UPDATE
       SET status = 'paid', provider_payment_id = EXCLUDED.provider_payment_id,
           metadata = EXCLUDED.metadata, confirmed_at=COALESCE(payment_transactions.confirmed_at,EXCLUDED.confirmed_at),confirmation_source=COALESCE(payment_transactions.confirmation_source,EXCLUDED.confirmation_source),updated_at = now()
       WHERE payment_transactions.reservation_id = EXCLUDED.reservation_id
         AND payment_transactions.amount = EXCLUDED.amount
         AND payment_transactions.currency = EXCLUDED.currency
       RETURNING confirmation_email_sent_at`,
      [reservationId, Number(reservation.total_amount), session.id, `stripe:${session.id}`, JSON.stringify({ checkoutSessionId: session.id })],
    )
    if (!paymentRows.length) throw new Error(`Stripe payment transaction mismatch for ${session.id}`)
    const snapshotResult = await client.query('SELECT input, nightly_breakdown, gross_lodging_cents, discounts_cents, addons_cents, cleaning_cents, linen_cents, service_fee_cents, tourist_tax_cents, host_commission_cents, traveler_total_cents, host_net_cents, tax_rule_id FROM reservation_pricing_snapshots WHERE reservation_id = $1', [reservation.id])
    if (snapshotResult.rows[0]) {
      const snapshot = snapshotResult.rows[0]
      await recordPricingTransactions(client, reservation.id, { currency: 'EUR', input: snapshot.input, nightlyBreakdown: snapshot.nightly_breakdown, taxRuleId: snapshot.tax_rule_id, totals: {
        grossLodgingCents: Number(snapshot.gross_lodging_cents), discountsCents: Number(snapshot.discounts_cents), addonsCents: Number(snapshot.addons_cents), cleaningCents: Number(snapshot.cleaning_cents), linenCents: Number(snapshot.linen_cents), serviceFeeCents: Number(snapshot.service_fee_cents), touristTaxCents: Number(snapshot.tourist_tax_cents), hostCommissionCents: Number(snapshot.host_commission_cents), travelerTotalCents: Number(snapshot.traveler_total_cents), hostNetCents: Number(snapshot.host_net_cents),
      } }, session.id)
    }
    emailData = {
      to: reservation.email,
      guestName: reservation.guest_name,
      title: reservation.title,
      checkIn: dateOnly(reservation.check_in),
      checkOut: dateOnly(reservation.check_out),
      total: Number(reservation.total_amount),
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('[Stripe] checkout reconciliation failed', JSON.stringify({ sessionId: session.id, eventPaymentIntent: session.payment_intent?.id ?? session.payment_intent ?? null, draftId: draftId ?? null, reservationId: reservationId ?? null, message: error.message }))
    if ((draftId || reservationId) && (error.code === '23P01' || error.code === 'CALENDAR_UNAVAILABLE') && session.payment_intent) {
      const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent.id
      await paymentPool.query(`INSERT INTO calendar_payment_reconciliations
        (session_id, payment_intent_id, draft_id, reservation_id, amount_cents, currency, reason)
        VALUES ($1, $2, $3, $4, $5, $6, 'calendar_unavailable')
        ON CONFLICT (session_id) DO NOTHING`, [session.id, intentId, draftId || null, reservationId || null, session.amount_total, session.currency.toUpperCase()])
      const { rows: reconciliationRows } = await paymentPool.query('SELECT payment_intent_id, draft_id, reservation_id, amount_cents, currency FROM calendar_payment_reconciliations WHERE session_id = $1', [session.id])
      const reconciliation = reconciliationRows[0]
      if (reconciliation.payment_intent_id !== intentId || reconciliation.draft_id !== (draftId || null) ||
          reconciliation.reservation_id !== (reservationId || null) || Number(reconciliation.amount_cents) !== session.amount_total ||
          reconciliation.currency.trim().toLowerCase() !== session.currency) throw new Error(`Stripe calendar reconciliation metadata mismatch for ${session.id}`)
      try {
        const refund = await paymentStripe.refunds.create({ payment_intent: intentId }, { idempotencyKey: `unavailable:${session.id}` })
        const refundSucceeded = refund?.status === 'succeeded'
        await paymentPool.query(`UPDATE calendar_payment_reconciliations
          SET status = $2, refund_id = $3, last_error = NULL, updated_at = now() WHERE session_id = $1`,
        [session.id, refundSucceeded ? 'refunded' : 'pending', refund?.id || null])
        if (!refundSucceeded) throw Object.assign(new Error(`Stripe refund ${refund?.id || 'unknown'} requires reconciliation`), { code: 'REFUND_PENDING' })
      } catch (refundError) {
        if (refundError.code !== 'REFUND_PENDING') await paymentPool.query(`UPDATE calendar_payment_reconciliations
          SET status = 'error', last_error = $2, updated_at = now() WHERE session_id = $1`, [session.id, refundError.code || 'refund_failed'])
        throw refundError
      }
    }
    throw error
  } finally {
    client.release()
  }

  if (emailData && reservationId) {
    try {if(financialReportingService)await financialReportingService.reconcileCheckout(session.id)}
    catch {console.warn('[Finance] Read-only charge reconciliation pending; manual reconciliation required.',{reservationId})}
    const invoiceClient = await paymentPool.connect()
    try {
      await invoiceClient.query('BEGIN')
      const invoice = await ensureFinalInvoiceForReservation(invoiceClient, reservationId, null)
      if (invoice) {
        emailData.invoiceNumber = invoice.invoice_number
        emailData.invoiceUrl = await createInvoiceAccessUrl(invoiceClient, invoice.id)
      } else {
        console.warn('[Billing] Invoice not generated: legal entity or pricing snapshot is not configured', { reservationId })
      }
      await invoiceClient.query('COMMIT')
    } catch (error) {
      await invoiceClient.query('ROLLBACK')
      console.error('[Billing] Invoice generation failed after paid reservation', { reservationId, message: error.message })
    } finally { invoiceClient.release() }
  }

  if (emailData) {
    const emailClient = await paymentPool.connect()
    try {
      await emailClient.query('BEGIN')
      const { rows } = await emailClient.query(
        `SELECT confirmation_email_sent_at FROM payment_transactions
         WHERE provider='stripe' AND provider_payment_id=$1 AND status='paid' FOR UPDATE`, [session.id])
      if (!rows[0]) throw new Error(`Stripe payment ${session.id} disappeared before confirmation`)
      if (!rows[0].confirmation_email_sent_at && await sendConfirmation(emailData)) {
        await emailClient.query(`UPDATE payment_transactions SET confirmation_email_sent_at=now(), updated_at=now()
          WHERE provider='stripe' AND provider_payment_id=$1`, [session.id])
      }
      await emailClient.query('COMMIT')
    } catch (error) { await emailClient.query('ROLLBACK'); throw error }
    finally { emailClient.release() }
  }
  try {
    await (dependencies.runScheduledMessages || runScheduledMessagesOnce)({ trigger: 'confirmation', reservationId, sanitize: sanitizeMessageHtml })
  } catch (error) {
    console.error('[ScheduledMessages] confirmation trigger failed', { code: error.code ?? 'confirmation_worker_error' })
  }
  return { reservationId, invoiceNumber: emailData?.invoiceNumber || null, invoiceUrl: emailData?.invoiceUrl || null }
}

function formatConfirmationDate(value) {
  const normalized = dateOnly(value)
  if (!normalized) return ''
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(`${normalized}T12:00:00Z`))
    .replace('.', '')
}

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), asyncRoute(async (req, res) => {
  if (!stripe || !stripeWebhookSecret) return res.status(503).json({ error: 'Le webhook Stripe n’est pas configuré.' })
  let event
  try {
    event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), stripeWebhookSecret)
  } catch (error) {
    console.error('Stripe webhook signature failed:', error.message)
    return res.status(400).json({ error: 'Signature Stripe invalide.' })
  }

  if (
    !isStripeEventAllowed(event)
  ) {
    console.warn('[Stripe] Live event rejected in staging')

    return res.status(400).json({
      error: 'Live Stripe events are forbidden in staging'
    })
  }

  if(event.type.startsWith('payout.')) {
    if(financialReportingService)await financialReportingService.webhook(event)
    try {await payoutVerificationService.webhook(event)}
    catch(error){if(error.status)return res.status(error.status).json({error:error.message,code:error.code});throw error}
    return res.json({received:true})
  }
  if(financialReportingService)await financialReportingService.webhook(event)

  if ((event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') && event.data.object.mode === 'setup') {
    await completeStripeSetup(event.data.object, { stripe, pool })
  } else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    await completeStripeCheckout(event.data.object)
  } else if (event.type === 'checkout.session.expired') {
    const reservationId = event.data.object.metadata?.reservationId
    if (reservationId) {
      await pool.query(
        `UPDATE reservations SET status = 'cancelled'
         WHERE id = $1 AND status = 'pending'`,
        [reservationId],
      )
    }
  }
  res.json({ received: true })
}))

app.use('/api/admin/scheduled-messages', express.json({ limit: '15mb' }))
app.use('/api/admin/billing', express.json({ limit: '15mb' }))
app.use(express.json({ limit: '512kb' }))

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de tentatives. Réessayez dans quelques minutes.' },
})
const verificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Trop de demandes. Réessayez dans quelques minutes.' },
})

const emailSchema = z.string().trim().email().max(254).transform((value) => value.toLowerCase())
const registerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: emailSchema,
  password: z.string().min(8).max(128),
})
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) })
const safeUser = ({ id, full_name, first_name, last_name, email, avatar_url, address, phone, is_active, role, email_verified_at }) => ({
  id,
  name: full_name,
  firstName: first_name || full_name?.split(' ')[0] || '',
  lastName: last_name || full_name?.split(' ').slice(1).join(' ') || '',
  email,
  avatarUrl: avatar_url || '',
  address: address || '',
  phone: phone || '',
  active: is_active !== false,
  role: role || 'user',
  emailVerified: Boolean(email_verified_at),
})
const tokenFor = (user) => jwt.sign({ sub: user.id }, jwtSecret, { expiresIn: '7d', issuer: 'foyaltoloman-api' })

const ensureHostRoleForExistingListings = async (user) => {
  if (!user || user.role !== 'user') return user
  const { rows } = await pool.query(`UPDATE users u SET role='host', updated_at=now()
    WHERE u.id=$1 AND u.role='user'
      AND EXISTS (SELECT 1 FROM listings l WHERE l.host_id=u.id AND l.status <> 'archived')
    RETURNING u.id, u.full_name, u.first_name, u.last_name, u.email, u.avatar_url, u.address, u.phone, u.is_active, u.role, u.email_verified_at`, [user.id])
  return rows[0] || user
}

async function issueVerificationToken(client, user) {
  const { token, tokenHash } = createVerificationToken()
  await client.query('DELETE FROM email_verification_tokens WHERE user_id = $1', [user.id])
  await client.query(
    `INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at)
     VALUES ($1, $2, $3, now() + ($4::text || ' hours')::interval)`,
    [tokenHash, user.id, user.email, verificationTtlHours],
  )
  return token
}
const oauthStateCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax',
  path: '/api/auth/google/callback',
}

function googleResultUrl(key, value) {
  const url = new URL('/', appBaseUrl)
  url.hash = new URLSearchParams({ [key]: value }).toString()
  return url.toString()
}

async function requireAuth(req, res, next) {
  const authorization = req.get('authorization')
  if (!authorization?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentification requise.' })
  }

  try {
    const payload = jwt.verify(authorization.slice(7), jwtSecret, { issuer: 'foyaltoloman-api' })
    const { rows } = await pool.query('SELECT is_active FROM users WHERE id = $1', [payload.sub])
    if (!rows[0] || !rows[0].is_active) return res.status(403).json({ error: 'Ce compte est désactivé.' })
    req.userId = payload.sub
    req.authIssuedAt = payload.iat
    return next()
  } catch {
    return res.status(401).json({ error: 'Votre session a expiré. Reconnectez-vous.' })
  }
}

function validate(schema, source = 'body') {
  return (req, res, next) => {
    const result = schema.safeParse(req[source])
    if (!result.success) {
      return res.status(400).json({
        error: 'Données invalides.',
        details: result.error.issues.map(({ path, message }) => ({ field: path.join('.'), message })),
      })
    }
    if (source === 'query') req.validatedQuery = result.data
    else req[source] = result.data
    return next()
  }
}

function validateUuidParam(name) {
  return (req, res, next) => {
    if (!z.uuid().safeParse(req.params[name]).success) {
      return res.status(400).json({ error: 'Identifiant invalide.' })
    }
    return next()
  }
}

function listingFromRow(row) {
  return {
    id: row.id,
    title: row.title,
    location: [row.city, row.country].filter(Boolean).join(', '),
    region: row.region,
    price: Number(row.price_per_night),
    cleaningFee: Number(row.cleaning_fee),
    rating: Number(row.average_rating),
    reviews: Number(row.review_count),
    category: row.category,
    image: row.cover_image_url,
    hostId: row.host_id,
    hostAvatarUrl: row.host_avatar_url || '',
    host: row.host_name,
    badge: row.badge || undefined,
    airbnbUrl: row.external_url || undefined,
    description: row.description,
    amenities: row.amenities || [],
  }
}

const listingSelect = `
  SELECT l.*, u.full_name AS host_name, u.avatar_url AS host_avatar_url,
    COALESCE(array_agg(DISTINCT a.amenity) FILTER (WHERE a.amenity IS NOT NULL), '{}') AS amenities
  FROM listings l
  JOIN users u ON u.id = l.host_id
  LEFT JOIN listing_amenities a ON a.listing_id = l.id
`

function dateOnly(value) {
  if (!value) return ''
  if (value instanceof Date && Number.isNaN(value.getTime())) return ''
  const normalized = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : ''
}

const bookingFromRow = (row) => ({
  id: row.id,
  stayId: row.listing_id,
  title: row.title,
  location: [row.city, row.country].filter(Boolean).join(', '),
  image: row.cover_image_url,
  checkIn: dateOnly(row.check_in),
  checkOut: dateOnly(row.check_out),
  guests: Number(row.guests),
  total: Number(row.total_amount),
  status: row.status,
  addons: (row.addons || []).map((addon) => ({
    name: addon.name,
    price: Number(addon.price),
    quantity: Number(addon.quantity),
    unitType: addon.unitType,
  })),
})

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1')
  res.json({ status: 'ok', database: 'connected' })
}))

async function expireUnpaidReservations() {
  try {
    const { rowCount } = await pool.query(
      `UPDATE reservations SET status = 'cancelled'
       WHERE status = 'pending' AND expires_at <= now()`,
    )
    if (rowCount) console.log(`Expired ${rowCount} unpaid reservation(s)`)
  } catch (error) {
    console.error('Unable to expire unpaid reservations:', { code: error.code ?? 'expiry_error' })
  }
}

const reservationExpiryTimer = setInterval(expireUnpaidReservations, 60_000)
reservationExpiryTimer.unref()
const initialReservationExpiry = expireUnpaidReservations()

app.post('/api/auth/register', loginLimiter, validate(registerSchema), asyncRoute(async (req, res) => {
  const { name, email, password } = req.body
  const passwordHash = await bcrypt.hash(password, 12)
  const client = await pool.connect()
  let user
  let verificationToken
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      'INSERT INTO users (full_name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, full_name, email, role, email_verified_at',
      [name, email, passwordHash],
    )
    user = rows[0]
    verificationToken = await issueVerificationToken(client, user)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return res.status(409).json({ error: 'Cette adresse e-mail possède déjà un compte.' })
    throw error
  } finally {
    client.release()
  }
  try { await sendEmailVerification({ to: user.email, name: user.full_name, token: verificationToken }) } catch (error) { console.error('Email verification delivery failed:', error.message) }
  res.status(201).json({ user: safeUser(user), token: tokenFor(user), verificationPending: true })
}))

app.post('/api/auth/login', loginLimiter, validate(loginSchema), asyncRoute(async (req, res) => {
  const { email, password } = req.body
  const { rows } = await pool.query('SELECT id, full_name, first_name, last_name, email, password_hash, avatar_url, address, phone, is_active, role, email_verified_at FROM users WHERE email = $1', [email])
  const user = rows[0]
  const passwordMatches = user?.password_hash ? await bcrypt.compare(password, user.password_hash) : false
  if (!passwordMatches) return res.status(401).json({ error: 'Adresse e-mail ou mot de passe incorrect.' })
  if (!user.is_active) return res.status(403).json({ error: 'Ce compte est désactivé.' })
  const normalizedUser = await ensureHostRoleForExistingListings(user)
  res.json({ user: safeUser(normalizedUser), token: tokenFor(normalizedUser) })
}))

app.get('/api/auth/me', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT id, full_name, first_name, last_name, email, avatar_url, address, phone, is_active, role, email_verified_at FROM users WHERE id = $1', [req.userId])
  if (!rows[0]) return res.status(401).json({ error: 'Compte introuvable.' })
  const normalizedUser = await ensureHostRoleForExistingListings(rows[0])
  res.json({ user: safeUser(normalizedUser) })
}))

const verificationSchema = z.object({ token: z.string().min(40).max(128) })
app.post('/api/auth/verify-email', verificationLimiter, validate(verificationSchema), asyncRoute(async (req, res) => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `UPDATE email_verification_tokens SET consumed_at = now()
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()
       RETURNING user_id, email`,
      [hashVerificationToken(req.body.token)],
    )
    if (!rows[0]) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Le lien de vérification est invalide, expiré ou a déjà été utilisé.' }) }
    const result = await client.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now()
       WHERE id = $1 AND email = $2
       RETURNING id, full_name, first_name, last_name, email, avatar_url, address, phone, is_active, role, email_verified_at`,
      [rows[0].user_id, rows[0].email],
    )
    if (!result.rows[0]) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Le lien de vérification est invalide pour cette adresse e-mail.' }) }
    await client.query('DELETE FROM email_verification_tokens WHERE user_id = $1 AND consumed_at IS NULL', [rows[0].user_id])
    await client.query('COMMIT')
    return res.json({ user: safeUser(result.rows[0]), verified: true })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}))

app.post('/api/auth/resend-verification', verificationLimiter, requireAuth, asyncRoute(async (req, res) => {
  const client = await pool.connect()
  let user
  let verificationToken
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `SELECT id, full_name, email, email_verified_at, created_at
       FROM users WHERE id = $1 FOR UPDATE`, [req.userId],
    )
    user = result.rows[0]
    if (!user || user.email_verified_at) { await client.query('COMMIT'); return res.json({ accepted: true }) }
    const recent = await client.query(
      `SELECT 1 FROM email_verification_tokens WHERE user_id = $1 AND created_at > now() - ($2::text || ' seconds')::interval LIMIT 1`,
      [user.id, verificationResendCooldownSeconds],
    )
    if (recent.rowCount) { await client.query('COMMIT'); return res.json({ accepted: true }) }
    verificationToken = await issueVerificationToken(client, user)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK'); throw error
  } finally { client.release() }
  try { await sendEmailVerification({ to: user.email, name: user.full_name, token: verificationToken }) } catch (error) { console.error('Email verification delivery failed:', error.message) }
  res.json({ accepted: true })
}))

const accountSchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: emailSchema,
  avatarUrl: z.union([
    z.string().trim().url().max(2048),
    z.string().regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/).max(500000),
    z.literal(''),
  ]).default(''),
  address: z.string().trim().max(250).default(''),
  phone: z.string().trim().max(30).default(''),
}).refine(({ firstName, lastName }) => `${firstName} ${lastName}`.trim().length <= 120, { message: 'Le nom complet est trop long.', path: ['lastName'] })

app.patch('/api/account', requireAuth, validate(accountSchema), asyncRoute(async (req, res) => {
  const { firstName, lastName, email, avatarUrl, address, phone } = req.body
  const client = await pool.connect()
  let user
  let verificationToken
  try {
    await client.query('BEGIN')
    const current = await client.query('SELECT email FROM users WHERE id = $1 FOR UPDATE', [req.userId])
    if (!current.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Compte introuvable.' }) }
    const emailChanged = current.rows[0].email !== email
    const result = await client.query(
      `UPDATE users SET first_name=$2, last_name=$3, full_name=$4, email=$5, avatar_url=$6, address=$7, phone=$8,
       email_verified_at = CASE WHEN $9::boolean THEN NULL ELSE email_verified_at END, updated_at=now()
       WHERE id=$1 RETURNING id, full_name, first_name, last_name, email, avatar_url, address, phone, is_active, role, email_verified_at`,
      [req.userId, firstName, lastName, `${firstName} ${lastName}`.trim(), email, avatarUrl, address, phone, emailChanged],
    )
    user = result.rows[0]
    if (emailChanged) verificationToken = await issueVerificationToken(client, user)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23505') return res.status(409).json({ error: 'Cette adresse e-mail possède déjà un compte.' })
    throw error
  } finally { client.release() }
  if (verificationToken) {
    try { await sendEmailVerification({ to: user.email, name: user.full_name, token: verificationToken }) } catch (error) { console.error('Email verification delivery failed:', error.message) }
  }
  res.json({ user: safeUser(user), verificationPending: Boolean(verificationToken) })
}))

app.get('/api/auth/providers', (_req, res) => {
  res.json({ googleEnabled: Boolean(googleOAuthClient) })
})

app.get('/api/auth/google', (req, res) => {
  if (!googleOAuthClient) {
    return res.status(503).json({ error: 'La connexion Google n’est pas encore configurée.' })
  }
  const state = randomBytes(32).toString('hex')
  res.cookie('foyaltoloman_google_state', state, { ...oauthStateCookieOptions, maxAge: 10 * 60 * 1000 })
  return res.redirect(googleOAuthClient.generateAuthUrl({
    access_type: 'online',
    prompt: 'select_account',
    scope: ['openid', 'email', 'profile'],
    state,
    nonce: state,
  }))
})

app.get('/api/auth/google/callback', asyncRoute(async (req, res) => {
  const stateCookie = req.cookies?.foyaltoloman_google_state
  const state = typeof req.query.state === 'string' ? req.query.state : ''
  res.clearCookie('foyaltoloman_google_state', oauthStateCookieOptions)

  if (!googleOAuthClient) return res.redirect(googleResultUrl('auth_error', 'google_not_configured'))
  if (!stateCookie || !state || stateCookie.length !== state.length ||
      !timingSafeEqual(Buffer.from(stateCookie), Buffer.from(state))) {
    return res.redirect(googleResultUrl('auth_error', 'google_invalid_state'))
  }
  if (req.query.error) return res.redirect(googleResultUrl('auth_error', 'google_cancelled'))
  if (typeof req.query.code !== 'string') return res.redirect(googleResultUrl('auth_error', 'google_failed'))

  try {
    const { tokens } = await googleOAuthClient.getToken(req.query.code)
    if (!tokens.id_token) return res.redirect(googleResultUrl('auth_error', 'google_failed'))
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken: tokens.id_token,
      audience: process.env.GOOGLE_CLIENT_ID,
    })
    const googleUser = ticket.getPayload()
    if (!googleUser?.sub || googleUser.nonce !== state || !googleUser.email || googleUser.email_verified !== true) {
      return res.redirect(googleResultUrl('auth_error', 'google_unverified_email'))
    }

    const email = googleUser.email.toLowerCase()
    const fullName = (googleUser.name?.trim() || email.split('@')[0] || 'Utilisateur Google').slice(0, 120)
    const { rows } = await pool.query(
      `INSERT INTO users (full_name, email, email_verified_at, google_sub)
       VALUES ($1, $2, now(), $3)
       ON CONFLICT (email) DO UPDATE
       SET google_sub = COALESCE(users.google_sub, EXCLUDED.google_sub),
           email_verified_at = COALESCE(users.email_verified_at, EXCLUDED.email_verified_at)
       WHERE users.google_sub IS NULL OR users.google_sub = EXCLUDED.google_sub
       RETURNING id, full_name, email, role, email_verified_at`,
      [fullName, email, googleUser.sub],
    )
    if (!rows[0]) return res.redirect(googleResultUrl('auth_error', 'google_account_conflict'))

    const code = randomBytes(32).toString('base64url')
    const codeHash = createHash('sha256').update(code).digest('hex')
    await pool.query(
      `DELETE FROM google_auth_codes
       WHERE expires_at <= now() OR consumed_at < now() - interval '1 day'`,
    )
    await pool.query(
      `INSERT INTO google_auth_codes (code_hash, user_id, expires_at)
       VALUES ($1, $2, now() + interval '5 minutes')`,
      [codeHash, rows[0].id],
    )
    return res.redirect(googleResultUrl('google_code', code))
  } catch (error) {
    console.error('Google OAuth callback failed:', { code: error.code ?? 'oauth_error' })
    return res.redirect(googleResultUrl('auth_error', 'google_failed'))
  }
}))

const googleCodeSchema = z.object({ code: z.string().min(32).max(128) })
app.post('/api/auth/google/exchange', loginLimiter, validate(googleCodeSchema), asyncRoute(async (req, res) => {
  const codeHash = createHash('sha256').update(req.body.code).digest('hex')
  const { rows } = await pool.query(
    `UPDATE google_auth_codes SET consumed_at = now()
     WHERE code_hash = $1 AND consumed_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [codeHash],
  )
  if (!rows[0]) return res.status(401).json({ error: 'Le lien Google a expiré ou a déjà été utilisé.' })

  const { rows: users } = await pool.query(
    'SELECT id, full_name, first_name, last_name, email, avatar_url, address, phone, is_active, role, email_verified_at FROM users WHERE id = $1',
    [rows[0].user_id],
  )
  if (!users[0]) return res.status(401).json({ error: 'Compte Google introuvable.' })
  if (!users[0].is_active) return res.status(403).json({ error: 'Ce compte est désactivé.' })
  return res.json({ user: safeUser(users[0]), token: tokenFor(users[0]) })
}))

const listingFiltersSchema = z.object({
  category: z.string().trim().max(80).optional(),
  q: z.string().trim().max(120).optional(),
  maxPrice: z.coerce.number().positive().max(100000).optional(),
  checkIn: z.iso.date().optional(),
  checkOut: z.iso.date().optional(),
}).refine((value) => (!value.checkIn && !value.checkOut) || (value.checkIn && value.checkOut && value.checkOut > value.checkIn), { message: 'Dates invalides.' })

app.get('/api/listings', validate(listingFiltersSchema, 'query'), asyncRoute(async (req, res) => {
  const { category, q, maxPrice, checkIn, checkOut } = req.validatedQuery
  const conditions = ["l.status = 'published'"]
  const params = []
  if (category) {
    params.push(category)
    conditions.push(`l.category = $${params.length}`)
  }
  if (q) {
    params.push(`%${q}%`)
    conditions.push(`(l.city ILIKE $${params.length} OR l.region ILIKE $${params.length} OR l.title ILIKE $${params.length})`)
  }
  if (maxPrice) {
    params.push(maxPrice)
    conditions.push(`l.price_per_night <= $${params.length}`)
  }
  if (checkIn && checkOut) {
    params.push(checkIn, checkOut)
    const start = params.length - 1
    const end = params.length
    conditions.push(`NOT EXISTS (SELECT 1 FROM reservations r WHERE r.listing_id = l.id AND r.status IN ('pending', 'confirmed') AND (r.expires_at IS NULL OR r.expires_at > now()) AND r.check_in < $${end}::date AND r.check_out > $${start}::date)`)
    conditions.push(`NOT EXISTS (SELECT 1 FROM calendar_external_events e JOIN calendar_connections c ON c.id = e.connection_id WHERE c.listing_id = l.id AND c.enabled AND e.active AND e.check_in < $${end}::date AND e.check_out > $${start}::date)`)
    conditions.push(`NOT EXISTS (SELECT 1 FROM calendar_manual_blocks b WHERE b.listing_id = l.id AND b.check_in < $${end}::date AND b.check_out > $${start}::date)`)
    params.push(calendarSync.staleAfterMinutes)
    conditions.push(`NOT EXISTS (SELECT 1 FROM calendar_connections c WHERE c.listing_id = l.id AND c.enabled AND (c.last_success_at IS NULL OR c.last_success_at < now() - ($${params.length}::integer * interval '1 minute')))`)
  }
  const { rows } = await pool.query(
     `${listingSelect} WHERE ${conditions.join(' AND ')} GROUP BY l.id, u.full_name, u.avatar_url ORDER BY l.created_at DESC`,
    params,
  )
  res.json({ listings: rows.map((row) => ({ ...listingFromRow(row), status: row.status })) })
}))

app.get('/api/listings/:listingId/availability', validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const blocked = await blockedPeriods(pool, req.params.listingId)
  res.json({ blocked, stale: (await pool.query(`SELECT 1 FROM calendar_connections WHERE listing_id = $1 AND enabled AND
    (last_success_at IS NULL OR last_success_at < now() - ($2::integer * interval '1 minute')) LIMIT 1`, [req.params.listingId, calendarSync.staleAfterMinutes])).rowCount > 0 })
}))

const listingTypesQuery = `WITH existing AS (
  SELECT unnest(ARRAY['Cabane','Bord de mer','Montagne','Villa','Ville','Nature']) AS name
  UNION SELECT category FROM listings WHERE category IS NOT NULL AND btrim(category) <> ''
  UNION SELECT name FROM listing_types
) SELECT e.name, COALESCE(t.active, true) AS active FROM existing e
  LEFT JOIN listing_types t ON t.name=e.name ORDER BY e.name`;
app.get('/api/listing-types', asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(listingTypesQuery)
  res.json({ types: rows.filter((type) => type.active) })
}))
app.get('/api/admin/listing-types', requireAuth, (req, res, next) => requireSuperhost(req, res, next), asyncRoute(async (_req, res) => {
  res.json({ types: (await pool.query(listingTypesQuery)).rows })
}))
app.put('/api/admin/listing-types', requireAuth, (req, res, next) => requireSuperhost(req, res, next), validate(z.object({ name: z.string().trim().min(1).max(80), active: z.boolean() })), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(`INSERT INTO listing_types (name, active) VALUES ($1, $2)
    ON CONFLICT (lower(name)) DO UPDATE SET active=EXCLUDED.active, updated_at=now() RETURNING name, active`, [req.body.name, req.body.active])
  res.json({ type: rows[0] })
}))

const createListingSchema = z.object({
  cleaningFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  linenFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  serviceFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  additionalServices: z.array(z.object({ code: z.string().trim().min(1).max(50), name: z.string().trim().min(1).max(120), amountCents: z.number().int().min(0), billingUnit: z.enum(['stay', 'night', 'guest', 'guest_night']), mandatory: z.boolean(), commissionable: z.boolean() })).max(30).default([]),
  selectedCatalogAddonIds: z.array(z.string().uuid()).max(500).optional(),
  address: z.string().trim().max(500).optional(),
  wifiNetwork: z.string().max(128).optional(),
  wifiPassword: z.string().max(256).optional(),
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(5000),
  location: z.string().trim().min(2).max(180),
  price: z.coerce.number().positive().max(100000),
  category: z.string().trim().min(1).max(80),
  image: z.string().trim().url().max(2048),
  amenities: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
})

const draftMoney = z.union([z.literal(''), z.coerce.number().min(0).max(100000).multipleOf(0.01)])
const draftPayloadSchema = z.object({
  title: z.string().trim().max(120).optional(),
  description: z.string().trim().max(5000).optional(),
  location: z.string().trim().max(180).optional(),
  price: z.union([z.literal(''), z.coerce.number().positive().max(100000)]).optional(),
  category: z.string().trim().max(80).optional(),
  image: z.string().trim().max(2048).optional(),
  cleaningFee: draftMoney.optional(),
  linenFee: draftMoney.optional(),
  serviceFee: draftMoney.optional(),
  additionalServices: createListingSchema.shape.additionalServices.optional(),
  selectedCatalogAddonIds: createListingSchema.shape.selectedCatalogAddonIds,
  address: z.string().max(500).optional(),
  wifiNetwork: z.string().max(128).optional(),
  wifiPassword: z.string().max(256).optional(),
  amenities: createListingSchema.shape.amenities.optional(),
})
const draftPatchSchema = z.object({
  payload: draftPayloadSchema.optional(),
  step: z.coerce.number().int().min(0).max(10).optional(),
})
const duplicateCopySchema = z.array(z.enum(copyableListingFields)).max(20).default([])

async function hostCanManageListings(userId) {
  const { rows } = await pool.query('SELECT role = ANY($2::text[]) AND is_active AND email_verified_at IS NOT NULL AS privileged FROM users WHERE id=$1', [userId, [...privilegedRoles]])
  return Boolean(rows[0]?.privileged)
}

app.get('/api/host/listings', requireAuth, asyncRoute(async (req, res) => {
  const privileged = await hostCanManageListings(req.userId)
  const { rows } = await pool.query(`${listingSelect} WHERE l.status <> 'archived' AND ($1::boolean OR l.host_id=$2::uuid) GROUP BY l.id,u.full_name,u.avatar_url ORDER BY l.updated_at DESC`, [privileged, req.userId])
  res.json({ listings: rows.map((row) => ({ ...listingFromRow(row), status: row.status, address: row.address || '', wifiNetwork: row.wifi_network || '', wifiPassword: row.wifi_password || '' })) })
}))

app.get('/api/host/listings/:listingId', requireAuth, validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(`${listingSelect} WHERE l.id=$1 AND l.host_id=$2 AND l.status <> 'archived' GROUP BY l.id,u.full_name,u.avatar_url`, [req.params.listingId, req.userId])
  if (!rows[0]) return res.status(404).json({ error: 'Annonce introuvable ou non autorisée.' })
  const row = rows[0]
  res.json({ listing: { ...listingFromRow(row), status: row.status, address: row.address || '', wifiNetwork: row.wifi_network || '', wifiPassword: row.wifi_password || '' } })
}))

app.patch('/api/host/listings/:listingId', requireAuth, validateUuidParam('listingId'), validate(z.object({
  title: z.string().trim().min(3).max(120).optional(), description: z.string().trim().min(10).max(5000).optional(),
  location: z.string().trim().min(2).max(180).optional(), category: z.string().trim().min(1).max(80).optional(),
  image: z.string().trim().url().max(2048).optional(), price: z.coerce.number().positive().max(100000).optional(),
  cleaningFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  linenFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  serviceFee: z.coerce.number().min(0).max(100000).multipleOf(0.01).optional(),
  address: z.string().max(500).optional(), wifiNetwork: z.string().max(128).optional(), wifiPassword: z.string().max(256).optional(),
  amenities: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
})), asyncRoute(async (req, res) => {
  const data = req.body
  const location = data.location?.split(',').map((part) => part.trim())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(`UPDATE listings SET title=COALESCE($2,title), description=COALESCE($3,description), city=COALESCE($4,city), country=COALESCE($5,country), category=COALESCE($6,category), cover_image_url=COALESCE($7,cover_image_url), price_per_night=COALESCE($8,price_per_night), address=COALESCE($9,address), wifi_network=COALESCE($10,wifi_network), wifi_password=COALESCE($11,wifi_password), cleaning_fee=COALESCE($12,cleaning_fee), updated_at=now() WHERE id=$1 AND host_id=$13 AND status <> 'archived' RETURNING id`, [req.params.listingId, data.title ?? null, data.description ?? null, location?.[0] ?? null, location?.at(-1) ?? null, data.category ?? null, data.image ?? null, data.price ?? null, data.address ?? null, data.wifiNetwork ?? null, data.wifiPassword ?? null, data.cleaningFee ?? null, req.userId])
    if (!result.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Annonce introuvable ou non autorisée.' }) }
    if (data.amenities) {
      await client.query('DELETE FROM listing_amenities WHERE listing_id=$1', [req.params.listingId])
      await client.query('INSERT INTO listing_amenities (listing_id,amenity) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING', [req.params.listingId, data.amenities])
    }
    for (const [field, code, label] of [['linenFee', 'linen', 'Frais de linge'], ['serviceFee', 'service', 'Frais de service']]) {
      if (data[field] === undefined) continue
      const cents = Math.round(Number(data[field]) * 100)
      await client.query(`INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable,active) VALUES ($1,$2,$3,$4,'stay',true,false,$4 > 0) ON CONFLICT (listing_id,code) DO UPDATE SET amount_cents=EXCLUDED.amount_cents,active=EXCLUDED.active,updated_at=now()`, [req.params.listingId, code, label, cents])
    }
    await client.query('COMMIT')
    res.json({ updated: true })
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}))

app.delete('/api/host/listings/:listingId', requireAuth, validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const result = await pool.query("UPDATE listings SET status='archived', updated_at=now() WHERE id=$1 AND host_id=$2 AND status <> 'archived' RETURNING id", [req.params.listingId, req.userId])
  if (!result.rowCount) return res.status(404).json({ error: 'Annonce introuvable ou non autorisée.' })
  res.status(204).end()
}))

app.get('/api/host/drafts', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(`SELECT d.id,d.source_listing_id,d.step,d.payload,d.created_at,d.updated_at,
    s.title AS source_title,s.cover_image_url AS source_image
    FROM host_listing_drafts d LEFT JOIN listings s ON s.id=d.source_listing_id
    WHERE d.owner_id=$1 ORDER BY d.updated_at DESC`, [req.userId])
  res.json({ drafts: rows })
}))

app.post('/api/host/drafts', requireAuth, validate(z.object({ sourceListingId: z.string().uuid().nullable().optional(), copy: duplicateCopySchema, payload: createListingSchema.partial().default({}) })), asyncRoute(async (req, res) => {
  const { sourceListingId = null, copy, payload } = req.body
  let initial = { ...payload }
  if (sourceListingId) {
    const privileged = await hostCanManageListings(req.userId)
    const source = await pool.query(`SELECT l.*,COALESCE(array_agg(DISTINCT a.amenity) FILTER (WHERE a.amenity IS NOT NULL),'{}') AS amenities
      FROM listings l LEFT JOIN listing_amenities a ON a.listing_id=l.id
      WHERE l.id=$1 AND l.status <> 'archived' AND ($2::boolean OR l.host_id=$3::uuid)
      GROUP BY l.id`, [sourceListingId, privileged, req.userId])
    if (!source.rows[0]) return res.status(404).json({ error: 'Annonce source introuvable ou non autorisée.' })
    const sourceRow = source.rows[0]
    initial = copyListingData(sourceRow, copy, initial)
  }
  const { rows } = await pool.query('INSERT INTO host_listing_drafts (owner_id,source_listing_id,payload) VALUES ($1,$2,$3::jsonb) RETURNING id,source_listing_id,step,payload,created_at,updated_at', [req.userId, sourceListingId, JSON.stringify(initial)])
  res.status(201).json({ draft: rows[0] })
}))

app.patch('/api/host/drafts/:draftId', requireAuth, validateUuidParam('draftId'), validate(draftPatchSchema), asyncRoute(async (req, res) => {
  const { payload = {}, step } = req.body
  const draft = await pool.query('SELECT payload FROM host_listing_drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE', [req.params.draftId, req.userId])
  if (!draft.rows[0]) return res.status(404).json({ error: 'Brouillon introuvable.' })
  const merged = { ...draft.rows[0].payload, ...payload }
  const result = await pool.query('UPDATE host_listing_drafts SET payload=$3::jsonb,step=COALESCE($4,step),updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING id,source_listing_id,step,payload,created_at,updated_at', [req.params.draftId, req.userId, JSON.stringify(merged), step ?? null])
  res.json({ draft: result.rows[0] })
}))

app.delete('/api/host/drafts/:draftId', requireAuth, validateUuidParam('draftId'), asyncRoute(async (req, res) => {
  const result = await pool.query('DELETE FROM host_listing_drafts WHERE id=$1 AND owner_id=$2 RETURNING id', [req.params.draftId, req.userId])
  if (!result.rowCount) return res.status(404).json({ error: 'Brouillon introuvable.' })
  res.status(204).end()
}))

app.post('/api/host/drafts/:draftId/publish', requireAuth, validateUuidParam('draftId'), asyncRoute(async (req, res) => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const draft = await client.query('SELECT * FROM host_listing_drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE', [req.params.draftId, req.userId])
    if (!draft.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Brouillon introuvable.' }) }
    const parsed = createListingSchema.safeParse(draft.rows[0].payload)
    if (!parsed.success) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Complétez toutes les informations obligatoires avant publication.', details: parsed.error.issues.map((issue) => issue.path.join('.')) }) }
    const data = parsed.data
    const [city, ...locationParts] = data.location.split(',').map((part) => part.trim())
    const region = locationParts.length > 1 ? locationParts.slice(0, -1).join(', ') : city
    const country = locationParts.at(-1) || 'France'
    const baseSlug = slugifyListingTitle(data.title)
    let slug = baseSlug
    for (let suffix = 2; ; suffix += 1) {
      if (!(await client.query('SELECT 1 FROM listings WHERE slug=$1', [slug])).rowCount) break
      slug = `${baseSlug}-${suffix}`
    }
    const inserted = await client.query(`INSERT INTO listings (host_id,slug,title,description,city,region,country,category,price_per_night,cover_image_url,address,wifi_network,wifi_password,cleaning_fee,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'draft') RETURNING id`, [req.userId, slug, data.title, data.description, city, region, country, data.category, data.price, data.image, data.address ?? '', data.wifiNetwork ?? '', data.wifiPassword ?? '', data.cleaningFee ?? 35])
    await client.query("UPDATE users SET role='host', updated_at=now() WHERE id=$1 AND role='user'", [req.userId])
    if (data.amenities.length) await client.query('INSERT INTO listing_amenities (listing_id,amenity) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING', [inserted.rows[0].id, data.amenities])
    if (Number(data.linenFee || 0) > 0) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [inserted.rows[0].id, 'linen', 'Frais de linge', Math.round(Number(data.linenFee) * 100), 'stay', true, false])
    if (Number(data.serviceFee || 0) > 0) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [inserted.rows[0].id, 'service', 'Frais de service', Math.round(Number(data.serviceFee) * 100), 'stay', true, false])
    for (const service of data.additionalServices) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [inserted.rows[0].id, service.code, service.name, service.amountCents, service.billingUnit, service.mandatory, service.commissionable])
    if (data.selectedCatalogAddonIds !== undefined) await client.query(`INSERT INTO listing_booking_addons (listing_id, addon_id, enabled)
      SELECT $1, id, id = ANY($2::uuid[]) FROM booking_addons WHERE active = true`, [inserted.rows[0].id, data.selectedCatalogAddonIds])
    await client.query('DELETE FROM host_listing_drafts WHERE id=$1', [req.params.draftId])
    await client.query('COMMIT')
    const listing = await pool.query(`${listingSelect} WHERE l.id=$1 GROUP BY l.id,u.full_name,u.avatar_url`, [inserted.rows[0].id])
    res.status(201).json({ listing: listingFromRow(listing.rows[0]) })
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}))

app.post('/api/listings', requireAuth, validate(createListingSchema), asyncRoute(async (req, res) => {
  const { title, description, location, price, category, image, amenities } = req.body
  const [city, ...locationParts] = location.split(',').map((part) => part.trim())
  const region = locationParts.length > 1 ? locationParts.slice(0, -1).join(', ') : city
  const country = locationParts.at(-1) || 'France'
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `INSERT INTO listings (host_id, title, description, city, region, country, category, price_per_night, cover_image_url, address, wifi_network, wifi_password, cleaning_fee, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'draft') RETURNING id`,
      [req.userId, title, description, city, region, country, category, price, image, req.body.address ?? '', req.body.wifiNetwork ?? '', req.body.wifiPassword ?? '', req.body.cleaningFee ?? 35],
    )
    const listingId = rows[0].id
    await client.query("UPDATE users SET role='host', updated_at=now() WHERE id=$1 AND role='user'", [req.userId])
    if (amenities.length) {
      await client.query(
        'INSERT INTO listing_amenities (listing_id, amenity) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING',
        [listingId, amenities],
      )
    }
    if (Number(req.body.linenFee || 0) > 0) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [listingId, 'linen', 'Frais de linge', Math.round(Number(req.body.linenFee) * 100), 'stay', true, false])
    if (Number(req.body.serviceFee || 0) > 0) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [listingId, 'service', 'Frais de service', Math.round(Number(req.body.serviceFee) * 100), 'stay', true, false])
    for (const service of req.body.additionalServices) await client.query('INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable) VALUES ($1,$2,$3,$4,$5,$6,$7)', [listingId, service.code, service.name, service.amountCents, service.billingUnit, service.mandatory, service.commissionable])
    await client.query('COMMIT')
    const listing = await pool.query(
      `${listingSelect} WHERE l.id = $1 GROUP BY l.id, u.full_name, u.avatar_url`,
      [listingId],
    )
    res.status(201).json({ listing: listingFromRow(listing.rows[0]) })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}))

app.get('/api/favorites', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT listing_id FROM favorites WHERE user_id = $1 ORDER BY created_at DESC', [req.userId])
  res.json({ listingIds: rows.map((row) => row.listing_id) })
}))

const requireSuperhost = asyncRoute(async (req, res, next) => {
  const result = await pool.query("SELECT 1 FROM users WHERE id = $1 AND role = ANY($2::text[]) AND is_active AND email_verified_at IS NOT NULL", [req.userId, [...privilegedRoles]])
  if (!result.rowCount) return res.status(403).json({ error: 'Cette fonction est réservée au superhôte.' })
  next()
})

const pricingSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  commissionModel: z.enum(['traveler_only', 'shared', 'host_only']).optional(),
  travelerRateBps: z.number().int().min(0).max(10000).optional(),
  hostRateBps: z.number().int().min(0).max(10000).optional(),
  travelerMinCents: z.number().int().min(0).nullable().optional(),
  travelerMaxCents: z.number().int().min(0).nullable().optional(),
  vatRateBps: z.number().int().min(0).max(10000).optional(),
  commissionBases: z.object({ lodging: z.boolean(), addons: z.boolean(), cleaning: z.boolean(), linen: z.boolean(), touristTax: z.literal(false), deposit: z.literal(false) }).optional(),
}).strict()

app.get('/api/admin/pricing/settings', requireAuth, requireSuperhost, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM pricing_platform_settings WHERE id = true')
  res.json({ settings: rows[0] || null })
}))

app.patch('/api/admin/pricing/settings', requireAuth, requireSuperhost, validate(pricingSettingsSchema), asyncRoute(async (req, res) => {
  const fields = {
    enabled: req.body.enabled,
    commission_model: req.body.commissionModel,
    traveler_rate_bps: req.body.travelerRateBps,
    host_rate_bps: req.body.hostRateBps,
    traveler_min_cents: req.body.travelerMinCents,
    traveler_max_cents: req.body.travelerMaxCents,
    vat_rate_bps: req.body.vatRateBps,
    commission_bases: req.body.commissionBases ? JSON.stringify(req.body.commissionBases) : undefined,
  }
  const updates = Object.entries(fields).filter(([, value]) => value !== undefined)
  if (!updates.length) return res.status(400).json({ error: 'Aucun paramètre tarifaire à modifier.' })
  const values = [req.userId]
  const clauses = updates.map(([column, value], index) => { values.push(value); return `${column} = $${index + 2}${column === 'commission_bases' ? '::jsonb' : ''}` })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const before = await client.query('SELECT row_to_json(p) AS state FROM pricing_platform_settings p WHERE id = true FOR UPDATE')
    const { rows } = await client.query(`UPDATE pricing_platform_settings SET ${clauses.join(', ')}, updated_by = $1, updated_at = now() WHERE id = true RETURNING *`, values)
    if (!rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Configuration tarifaire introuvable.' }) }
    await client.query(`INSERT INTO pricing_configuration_history (entity_type, changed_by, before_state, after_state) VALUES ('platform_settings', $1, $2::jsonb, $3::jsonb)`, [req.userId, JSON.stringify(before.rows[0]?.state || null), JSON.stringify(rows[0])])
    await client.query('COMMIT')
    res.json({ settings: rows[0] })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally { client.release() }
}))

app.get('/api/admin/listings', requireAuth, requireSuperhost, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(`${listingSelect} WHERE l.status <> 'archived' GROUP BY l.id, u.full_name, u.avatar_url ORDER BY l.created_at DESC`)
  res.json({ listings: rows.map((row) => ({ ...listingFromRow(row), address: row.address, wifiNetwork: row.wifi_network, wifiPassword: row.wifi_password, status: row.status })) })
}))

app.get('/api/calendars/access', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query("SELECT (u.role = ANY($2::text[]) AND u.is_active AND u.email_verified_at IS NOT NULL) OR EXISTS (SELECT 1 FROM listings WHERE host_id = u.id AND status <> 'archived') AS allowed FROM users u WHERE u.id = $1", [req.userId, [...privilegedRoles]])
  res.json({ allowed: rows[0].allowed })
}))

app.get(['/api/admin/calendars', '/api/calendars'], requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query("SELECT (role = ANY($2::text[]) AND is_active AND email_verified_at IS NOT NULL) AS superhost FROM users WHERE id = $1", [req.userId, [...privilegedRoles]])
  const allListings = rows[0]?.superhost === true
  const [listingResult, reservationResult] = await Promise.all([
    pool.query(`${listingSelect} WHERE l.status <> 'archived' AND ($1::boolean OR l.host_id = $2::uuid) GROUP BY l.id, u.full_name, u.avatar_url ORDER BY l.created_at DESC`, [allListings, req.userId]),
    pool.query(
      `SELECT r.id, r.listing_id, r.check_in, r.check_out, r.status, r.total_amount,
              guest.full_name AS guest_name, guest.avatar_url AS guest_avatar_url
       FROM reservations r
       JOIN users guest ON guest.id = r.guest_id
       JOIN listings l ON l.id = r.listing_id
       WHERE l.status <> 'archived' AND ($1::boolean OR l.host_id = $2::uuid)
       ORDER BY r.check_in ASC`, [allListings, req.userId],
    ),
  ])
  res.json({
    listings: listingResult.rows.map((row) => ({ ...listingFromRow(row), status: row.status })),
    reservations: reservationResult.rows.map((row) => ({
      id: row.id,
      listingId: row.listing_id,
      guestName: row.guest_name,
      guestAvatarUrl: row.guest_avatar_url,
      checkIn: dateOnly(row.check_in),
      checkOut: dateOnly(row.check_out),
      status: row.status,
      total: Number(row.total_amount),
    })),
    blocked: (await Promise.all(listingResult.rows.map(async (row) => ({ listingId: row.id, periods: await blockedPeriods(pool, row.id) })))).flatMap(({ listingId, periods }) => periods.map((period) => ({ ...period, listingId }))),
  })
}))

app.get('/api/admin/hosts', requireAuth, requireSuperhost, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    "SELECT id, full_name, email, role FROM users WHERE role IN ('user','host','superhost') AND is_active AND email_verified_at IS NOT NULL ORDER BY lower(full_name), lower(email)",
  )
  res.json({ hosts: rows.map(({ id, full_name, email, role }) => ({ id, name: full_name, email, role })) })
}))

app.get('/api/admin/users', requireAuth, requireSuperhost, asyncRoute(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.full_name, u.email, u.created_at, u.is_active, u.avatar_url, count(l.id)::int AS listing_count
     FROM users u
     LEFT JOIN listings l ON l.host_id = u.id AND l.status <> 'archived'
     GROUP BY u.id
     ORDER BY lower(u.full_name), lower(u.email)`,
  )
  res.json({ users: rows.map(({ id, full_name, email, created_at, is_active, avatar_url, listing_count }) => ({ id, name: full_name, email, createdAt: created_at, active: is_active, avatarUrl: avatar_url || '', listingCount: listing_count })) })
}))

const accountStatusSchema = z.object({ active: z.boolean() })
app.delete('/api/admin/users/:userId', requireAuth, requireSuperhost, validateUuidParam('userId'), asyncRoute(async (req, res) => {
  if (req.params.userId === req.userId) return res.status(409).json({ error: 'Vous ne pouvez pas supprimer votre propre compte.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const user = (await client.query('SELECT id,role FROM users WHERE id=$1 FOR UPDATE', [req.params.userId])).rows[0]
    if (!user) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Utilisateur introuvable.' }) }
    if (user.role === 'superhost') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Un compte superhôte ne peut pas être supprimé.' }) }
    // Inspect every FK, including cascading ones: never cascade-delete business data.
    const references = await client.query(`SELECT ns.nspname AS schema_name, rel.relname AS table_name, a.attname AS column_name
      FROM pg_constraint c JOIN pg_class rel ON rel.oid=c.conrelid JOIN pg_namespace ns ON ns.oid=rel.relnamespace
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
      WHERE c.contype='f' AND c.confrelid='users'::regclass`)
    const quote = value => '"' + value.replaceAll('"', '""') + '"'
    for (const reference of references.rows) {
      const related = await client.query(`SELECT 1 FROM ${quote(reference.schema_name)}.${quote(reference.table_name)} WHERE ${quote(reference.column_name)}=$1 LIMIT 1`, [user.id])
      if (related.rowCount) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Ce compte est lié à des données existantes. Désactivez-le plutôt que de supprimer son historique.' }) }
    }
    await client.query('DELETE FROM users WHERE id=$1', [user.id])
    await client.query('COMMIT'); res.json({ deleted: user.id })
  } catch (error) {
    await client.query('ROLLBACK')
    if (error.code === '23503') return res.status(409).json({ error: 'Ce compte est lié à des données existantes et ne peut pas être supprimé.' })
    throw error
  } finally { client.release() }
}))
app.patch('/api/admin/users/:userId/status', requireAuth, requireSuperhost, validateUuidParam('userId'), validate(accountStatusSchema), asyncRoute(async (req, res) => {
  if (req.params.userId === req.userId) return res.status(400).json({ error: 'Le superhôte ne peut pas désactiver son propre compte.' })
  const { rows } = await pool.query(
    'UPDATE users SET is_active=$2, updated_at=now() WHERE id=$1 RETURNING id, is_active',
    [req.params.userId, req.body.active],
  )
  if (!rows[0]) return res.status(404).json({ error: 'Utilisateur introuvable.' })
  res.json({ userId: rows[0].id, active: rows[0].is_active })
}))

const updateListingSchema = createListingSchema.omit({ amenities: true }).partial().extend({
  amenities: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  status: z.enum(['published', 'paused']).optional(),
  hostId: z.string().uuid().optional(),
})
app.patch('/api/admin/listings/:listingId', requireAuth, requireSuperhost, validateUuidParam('listingId'), validate(updateListingSchema), asyncRoute(async (req, res) => {
  const data = req.body
  const location = data.location?.split(',').map((part) => part.trim())
  if (data.hostId) {
    const host = await pool.query("SELECT 1 FROM users WHERE id=$1 AND role IN ('user','host','superhost') AND is_active AND email_verified_at IS NOT NULL", [data.hostId])
    if (!host.rowCount) return res.status(400).json({ error: 'L’hôte sélectionné est introuvable, inactif ou non vérifié.' })
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await client.query(
      `UPDATE listings SET title=COALESCE($2,title), description=COALESCE($3,description),
       city=COALESCE($4,city), country=COALESCE($5,country),
       price_per_night=COALESCE($6,price_per_night), category=COALESCE($7,category),
       cover_image_url=COALESCE($8,cover_image_url), host_id=COALESCE($9,host_id),
       status=COALESCE($10::listing_status,status), address=COALESCE($11,address),
       wifi_network=COALESCE($12,wifi_network), wifi_password=COALESCE($13,wifi_password), cleaning_fee=COALESCE($14,cleaning_fee), updated_at=now()
       WHERE id=$1 AND status <> 'archived' RETURNING id`,
      [req.params.listingId, data.title ?? null, data.description ?? null, location?.[0] ?? null, location ? location.at(-1) : null, data.price ?? null, data.category ?? null, data.image ?? null, data.hostId ?? null, data.status ?? null, data.address ?? null, data.wifiNetwork ?? null, data.wifiPassword ?? null, data.cleaningFee ?? null],
    )
    if (!result.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Annonce introuvable.' }) }
    if (data.hostId) await client.query("UPDATE users SET role='host', updated_at=now() WHERE id=$1 AND role='user'", [data.hostId])
    if (data.amenities) {
      await client.query('DELETE FROM listing_amenities WHERE listing_id=$1', [req.params.listingId])
      await client.query('INSERT INTO listing_amenities (listing_id, amenity) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [req.params.listingId, data.amenities])
    }
    for (const [field, code, label] of [['linenFee', 'linen', 'Frais de linge'], ['serviceFee', 'service', 'Frais de service']]) {
      if (data[field] === undefined) continue
      const cents = Math.round(Number(data[field]) * 100)
      await client.query(`INSERT INTO listing_services (listing_id,code,name,amount_cents,billing_unit,mandatory,commissionable,active)
        VALUES ($1,$2,$3,$4,'stay',true,false,$4 > 0)
        ON CONFLICT (listing_id,code) DO UPDATE SET amount_cents=EXCLUDED.amount_cents, active=EXCLUDED.active, updated_at=now()`, [req.params.listingId, code, label, cents])
    }
    await client.query('COMMIT')
    res.json({ updated: true })
  } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
}))

app.delete('/api/admin/listings/:listingId', requireAuth, requireSuperhost, validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const result = await pool.query("UPDATE listings SET status='archived', updated_at=now() WHERE id=$1 AND status <> 'archived' RETURNING id", [req.params.listingId])
  if (!result.rowCount) return res.status(404).json({ error: 'Annonce introuvable.' })
  res.json({ deleted: true })
}))

app.put('/api/favorites/:listingId', requireAuth, validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `INSERT INTO favorites (user_id, listing_id)
     SELECT $1, id FROM listings WHERE id = $2 AND status = 'published'
     ON CONFLICT DO NOTHING RETURNING listing_id`,
    [req.userId, req.params.listingId],
  )
  if (!rows.length) {
    const existing = await pool.query('SELECT 1 FROM favorites WHERE user_id = $1 AND listing_id = $2', [req.userId, req.params.listingId])
    if (!existing.rowCount) return res.status(404).json({ error: 'Logement introuvable.' })
  }
  res.status(204).end()
}))

app.delete('/api/favorites/:listingId', requireAuth, validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  await pool.query('DELETE FROM favorites WHERE user_id = $1 AND listing_id = $2', [req.userId, req.params.listingId])
  res.status(204).end()
}))

app.get('/api/booking-addons', asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ba.id, ba.code, ba.name, ba.description, ba.price, ba.category, ba.image_url AS "imageUrl", ba.price_unit AS "priceUnit"
     FROM booking_addons ba LEFT JOIN listing_booking_addons lba ON lba.addon_id=ba.id AND lba.listing_id=$1::uuid
     WHERE ba.active = true AND COALESCE(lba.enabled, true)
     UNION ALL
     SELECT id, code, name, short_description AS description, amount_cents / 100.0 AS price,
       category, photo_url AS "imageUrl",
       CASE billing_unit WHEN 'stay' THEN 'fixed' WHEN 'night' THEN 'per_night' WHEN 'guest' THEN 'per_guest' WHEN 'guest_night' THEN 'per_guest_night' ELSE billing_unit END AS "priceUnit"
       FROM listing_services WHERE active = true AND mandatory = false AND ($1::uuid IS NOT NULL AND listing_id = $1::uuid)
     ORDER BY name`,
    [req.query.listingId || null],
  )
  res.json({
    addons: rows.map((addon) => ({ ...addon, price: Number(addon.price) })),
  })
}))

app.get('/api/bookings', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.*, l.title, l.city, l.country, l.cover_image_url,
       COALESCE((
         SELECT json_agg(json_build_object(
           'name', ra.name_snapshot, 'price', ra.unit_price, 'quantity', ra.quantity,
           'unitType', ra.billing_unit_snapshot
         ) ORDER BY ra.id)
         FROM reservation_addons ra WHERE ra.reservation_id = r.id
       ), '[]'::json) AS addons
     FROM reservations r JOIN listings l ON l.id = r.listing_id
     WHERE r.guest_id = $1 ORDER BY r.created_at DESC`,
    [req.userId],
  )
  const bookings = await Promise.all(rows.map(async (row) => {
    const booking = bookingFromRow(row)
    const snapshot=(await pool.query('SELECT gross_lodging_cents,discounts_cents,cleaning_cents,linen_cents,addons_cents,service_fee_cents,tourist_tax_cents,traveler_total_cents,input FROM reservation_pricing_snapshots WHERE reservation_id=$1',[row.id])).rows[0]
    booking.paymentBreakdown=snapshot?{lodging:snapshot.gross_lodging_cents,discount:snapshot.discounts_cents,cleaning:snapshot.cleaning_cents,linen:snapshot.linen_cents,addons:snapshot.addons_cents,serviceFee:snapshot.service_fee_cents,touristTax:snapshot.tourist_tax_cents,vat:snapshot.input?.billingVat?.amountCents??null,total:snapshot.traveler_total_cents}:null
    const invoice = (await pool.query("SELECT id,invoice_number FROM billing_invoices WHERE reservation_id=$1 AND invoice_type='final' AND status='issued' ORDER BY created_at DESC LIMIT 1", [row.id])).rows[0]
    if (invoice) {
      const invoiceClient = await pool.connect()
      try {
        await invoiceClient.query('BEGIN')
        booking.invoiceNumber = invoice.invoice_number
        booking.invoiceUrl = await createInvoiceAccessUrl(invoiceClient, invoice.id)
        await invoiceClient.query('COMMIT')
      } catch (error) { await invoiceClient.query('ROLLBACK'); throw error } finally { invoiceClient.release() }
    }
    return booking
  }))
  res.json({ bookings })
}))

app.post('/api/bookings/:bookingId/cancel', requireAuth, validateUuidParam('bookingId'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE reservations SET status = 'cancelled', expires_at = NULL, updated_at = now()
     WHERE id = $1 AND guest_id = $2 AND status IN ('pending', 'confirmed')
       AND check_in > (now() AT TIME ZONE 'America/Martinique')::date
     RETURNING id`,
    [req.params.bookingId, req.userId],
  )
  if (!rows.length) return res.status(409).json({ error: 'Annulation impossible : réservation inactive ou délai dépassé. Vous pouvez annuler jusqu’à la veille de l’arrivée.' })
  res.json({ id: rows[0].id, status: 'cancelled' })
}))

app.post('/api/payments/verify', requireAuth, asyncRoute(async (req, res) => {
  if (stripeMode === 'disabled') return res.status(503).json({ error: 'Rapprochement Stripe désactivé.' })
  const sessionId = req.body?.sessionId
  if (typeof sessionId !== 'string' || !sessionId.startsWith('cs_') || sessionId.length > 255) return res.status(400).json({ error: 'Session invalide.' })
  if (!stripe) return res.status(503).json({ error: 'Paiement indisponible.' })
  const draft = await pool.query('SELECT id FROM checkout_drafts WHERE stripe_session_id = $1 AND guest_id = $2', [sessionId, req.userId])
  if (!draft.rowCount) return res.status(404).json({ error: 'Paiement introuvable.' })
  const session = await stripe.checkout.sessions.retrieve(sessionId)
  if (session.payment_status !== 'paid') return res.status(409).json({ error: 'Un incident est survenu lors du paiement de votre réservation, veuillez réessayer de nouveau. Votre réservation n’a pas été confirmée.' })
  const confirmation = await completeStripeCheckout(session)
  res.json({ confirmed: true, invoice: confirmation?.invoiceUrl ? { number: confirmation.invoiceNumber, url: confirmation.invoiceUrl } : null })
}))

const createBookingSchema = z.object({
  taxableGuests: z.number().int().min(0).max(32).optional(),
  listingId: z.string().uuid(),
  checkIn: z.iso.date(),
  checkOut: z.iso.date(),
  guests: z.coerce.number().int().min(1).max(32),
  addOns: z.array(z.object({
    id: z.string().uuid(),
    quantity: z.number().int().min(1).max(12),
  })).max(25).default([]),
  addOnIds: z.array(z.string().uuid()).max(25).default([]),
}).refine(({ checkIn, checkOut }) => checkOut > checkIn, {
  message: 'La date de départ doit être après la date d’arrivée.',
  path: ['checkOut'],
}).refine(({ checkIn }) => checkIn >= new Date().toISOString().slice(0, 10), {
  message: 'La date d’arrivée ne peut pas être dans le passé.',
  path: ['checkIn'],
}).refine(({ addOns, addOnIds }) => !(addOns.length && addOnIds.length), {
  message: 'Envoyez les options dans un seul format.',
}).refine(({ addOns }) => new Set(addOns.map((addon) => addon.id)).size === addOns.length, {
  message: 'Une option ne peut être sélectionnée qu’une fois.',
}).refine(({ addOnIds }) => new Set(addOnIds).size === addOnIds.length, {
  message: 'Une option ne peut être sélectionnée qu’une fois.',
})

app.post('/api/pricing/quote', requireAuth, validate(createBookingSchema), asyncRoute(async (req, res) => {
  const requestedAddons = req.body.addOns.length ? req.body.addOns : req.body.addOnIds.map((id) => ({ id, quantity: 1 }))
  const quote = await calculatePricingQuote(pool, { ...req.body, requestedAddons })
  res.json(quote)
}))

app.post('/api/bookings', requireAuth, validate(createBookingSchema), asyncRoute(async (req, res) => {
  if (!enableStripePayments) return res.status(503).json({ error: 'Paiements désactivés.' })
  const { listingId, checkIn, checkOut, guests, addOns, addOnIds } = req.body
  const requestedAddons = addOns.length ? addOns : addOnIds.map((id) => ({ id, quantity: 1 }))
  const requestedAddonIds = requestedAddons.map((addon) => addon.id)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const listingResult = await client.query(
      `SELECT id, host_id, price_per_night, cleaning_fee, max_guests FROM listings
       WHERE id = $1 AND status = 'published' FOR UPDATE`,
      [listingId],
    )
    const listing = listingResult.rows[0]
    if (!listing) {
      await client.query('ROLLBACK')
      return res.status(404).json({ error: 'Ce logement n’est plus disponible.' })
    }
    if (listing.host_id === req.userId) {
      await client.query('ROLLBACK')
      return res.status(400).json({ error: 'Vous ne pouvez pas réserver votre propre logement.' })
    }
    if (guests > listing.max_guests) {
      await client.query('ROLLBACK')
      return res.status(400).json({ error: `Ce logement accepte au maximum ${listing.max_guests} voyageurs.` })
    }

    const addonResult = await client.query(
      `SELECT ba.id, ba.code, ba.name, ba.price, ba.price_unit FROM booking_addons ba
       LEFT JOIN listing_booking_addons lba ON lba.addon_id=ba.id AND lba.listing_id=$2
       WHERE ba.id = ANY($1::uuid[]) AND ba.active = true AND COALESCE(lba.enabled, true)
       UNION ALL
       SELECT id, code, name, amount_cents / 100.0 AS price,
         CASE billing_unit WHEN 'stay' THEN 'fixed' WHEN 'night' THEN 'per_night' WHEN 'guest' THEN 'per_guest' WHEN 'guest_night' THEN 'per_guest_night' ELSE billing_unit END AS price_unit
       FROM listing_services WHERE listing_id = $2 AND active = true AND mandatory = false AND id = ANY($1::uuid[])`,
      [requestedAddonIds, listingId],
    )
    if (addonResult.rowCount !== requestedAddonIds.length) {
      await client.query('ROLLBACK')
      return res.status(400).json({ error: 'Une option sélectionnée n’est plus disponible. Actualisez puis réessayez.' })
    }
    const requestedQuantities = new Map(requestedAddons.map((addon) => [addon.id, addon.quantity]))
    const selectedAddons = addonResult.rows.map((addon) => ({
      ...addon,
      price: Number(addon.price),
      quantity: requestedQuantities.get(addon.id),
    }))
    if (selectedAddons.some((addon) => addon.price_unit === 'fixed' && addon.quantity !== 1)) {
      await client.query('ROLLBACK')
      return res.status(400).json({ error: 'La quantité de cette option doit être égale à une unité.' })
    }

    await client.query(
      `UPDATE reservations SET status = 'cancelled'
       WHERE listing_id = $1 AND status = 'pending' AND expires_at <= now()`,
      [listingId],
    )
    const pricing = await calculatePricingQuote(client, { listingId, checkIn, checkOut, guests, taxableGuests: req.body.taxableGuests, requestedAddons })
    const status = await availability(client, listingId, checkIn, checkOut)
    if (!status.available) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: status.reason === 'stale' ? 'Calendrier externe obsolète : réservation temporairement suspendue.' : 'Ces dates ne sont plus disponibles.' })
    }
    if (!stripe) throw new Error('Stripe unavailable')
    const totalCents = pricing.totals.travelerTotalCents
    const total = totalCents / 100
    const payload = { listingId, checkIn, checkOut, guests, price: pricing.nightlyBreakdown[0].cents / 100, serviceFee: pricing.totals.serviceFeeCents / 100, cleaningFee: pricing.totals.cleaningCents / 100, total, addons: pricing.addons, pricing }
    const draftResult = await client.query(
      'INSERT INTO checkout_drafts (guest_id, payload) VALUES ($1, $2::jsonb) RETURNING id',
      [req.userId, JSON.stringify(payload)],
    )
    const draftId = draftResult.rows[0].id
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      ui_mode: 'embedded_page',
      line_items: [{ price_data: { currency: 'eur', unit_amount: Math.round(total * 100), product_data: { name: 'Votre séjour' } }, quantity: 1 }],
      metadata: { draftId },
      payment_intent_data: { metadata: { draftId } },
      return_url: `${appBaseUrl}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      redirect_on_completion: 'always',
      locale: 'fr',
    }, { idempotencyKey: `draft:${draftId}` })
    await client.query('UPDATE checkout_drafts SET stripe_session_id = $2 WHERE id = $1', [draftId, session.id])
    await client.query('COMMIT')
    res.status(201).json({ clientSecret: session.client_secret })
  } catch (error) {
    await client.query('ROLLBACK')
    console.error('Checkout creation failed:', { code: error.code ?? 'checkout_error' })
    return res.status(502).json({ error: 'Un incident est survenu lors du paiement de votre réservation, veuillez réessayer de nouveau. Votre réservation n’a pas été confirmée.' })
  } finally {
    client.release()
  }
}))

app.post('/api/bookings/:bookingId/checkout', requireAuth, validateUuidParam('bookingId'), asyncRoute(async (req, res) => {
  if (!enableStripePayments) return res.status(503).json({ error: 'Paiements désactivés.' })
  if (!stripe) return res.status(503).json({ error: 'Le paiement Stripe n’est pas encore configuré.' })

  const { rows } = await pool.query(
    `SELECT r.id, r.listing_id, r.check_in, r.check_out, r.total_amount, r.status, r.expires_at, l.title, u.email
     FROM reservations r
     JOIN listings l ON l.id = r.listing_id
     JOIN users u ON u.id = r.guest_id
     WHERE r.id = $1 AND r.guest_id = $2`,
    [req.params.bookingId, req.userId],
  )
  const reservation = rows[0]
  if (!reservation) return res.status(404).json({ error: 'Réservation introuvable.' })
  if (reservation.status !== 'pending' || !reservation.expires_at || new Date(reservation.expires_at) <= new Date()) {
    return res.status(409).json({ error: 'Cette réservation n’est plus payable.' })
  }

  const { rows: addons } = await pool.query(
    `SELECT name_snapshot AS name, unit_price, quantity, line_total
     FROM reservation_addons WHERE reservation_id = $1 ORDER BY id`,
    [reservation.id],
  )
  const lineItems = [
    {
      price_data: {
        currency: 'eur',
        unit_amount: Math.round(Number(reservation.total_amount) * 100) - addons.reduce((sum, addon) => sum + Math.round(Number(addon.line_total) * 100), 0),
        product_data: { name: reservation.title },
      },
      quantity: 1,
    },
    ...addons.map((addon) => ({
      price_data: {
        currency: 'eur',
        unit_amount: Math.round(Number(addon.unit_price) * 100),
        product_data: { name: addon.name },
      },
      quantity: addon.quantity,
    })),
  ]

  const checkClient = await pool.connect()
  try {
    await checkClient.query('BEGIN')
    await lockListing(checkClient, reservation.listing_id)
    const checked = await availability(checkClient, reservation.listing_id, dateOnly(reservation.check_in), dateOnly(reservation.check_out), { ignoreReservationId: reservation.id })
    if (!checked.available) { await checkClient.query('ROLLBACK'); return res.status(409).json({ error: 'Ces dates ne sont plus disponibles.' }) }
    await checkClient.query('COMMIT')
  } catch (error) { await checkClient.query('ROLLBACK'); throw error } finally { checkClient.release() }
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    ui_mode: 'embedded_page',
    line_items: lineItems,
    customer_email: reservation.email,
    client_reference_id: reservation.id,
    metadata: { reservationId: reservation.id },
    payment_intent_data: { metadata: { reservationId: reservation.id } },
    return_url: `${appBaseUrl}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    redirect_on_completion: 'if_required',
    locale: 'fr',
    submit_type: 'book',
  }, { idempotencyKey: `checkout:${reservation.id}` })

  await pool.query(
    `INSERT INTO payment_transactions
      (reservation_id, amount, currency, provider, provider_payment_id, idempotency_key, status, metadata)
     VALUES ($1, $2, 'EUR', 'stripe', $3, $4, 'pending', $5::jsonb)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [reservation.id, Number(reservation.total_amount), session.id, `stripe:${session.id}`, JSON.stringify({ checkoutSessionId: session.id })],
  )
  res.json({ clientSecret: session.client_secret })
}))

const conversationSchema = z.object({ bookingId: z.string().uuid() })
app.post('/api/conversations', requireAuth, validate(conversationSchema), asyncRoute(async (req, res) => {
  const { bookingId } = req.body
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `SELECT r.id, r.guest_id, r.listing_id, l.host_id
       FROM reservations r JOIN listings l ON l.id = r.listing_id WHERE r.id = $1`,
      [bookingId],
    )
    const booking = rows[0]
    if (!booking || ![booking.guest_id, booking.host_id].includes(req.userId)) {
      await client.query('ROLLBACK')
      return res.status(404).json({ error: 'Réservation introuvable.' })
    }
    const { rows: conversations } = await client.query(
      `INSERT INTO conversations (reservation_id, listing_id) VALUES ($1, $2)
       ON CONFLICT (reservation_id) WHERE reservation_id IS NOT NULL
       DO UPDATE SET reservation_id = EXCLUDED.reservation_id RETURNING id`,
      [booking.id, booking.listing_id],
    )
    const conversationId = conversations[0].id
    await client.query(
      `INSERT INTO conversation_participants (conversation_id, user_id)
       VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
      [conversationId, booking.guest_id, booking.host_id],
    )
    await client.query('COMMIT')
    res.status(201).json({ conversationId })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}))

app.get('/api/conversations', requireAuth, asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.reservation_id, c.updated_at, l.title, l.city, l.cover_image_url,
       host.full_name AS host_name, host.avatar_url AS host_avatar_url,
       (r.guest_id <> $1) AS is_host_view,
       r.check_in, r.check_out,
       CASE WHEN r.guest_id = $1 THEN host.full_name ELSE guest.full_name END AS contact_name,
       CASE WHEN r.guest_id = $1 THEN host.avatar_url ELSE guest.avatar_url END AS contact_avatar_url,
       CASE WHEN r.guest_id = $1 THEN host.id ELSE guest.id END AS contact_id,
       r.guests, r.total_amount, r.status,
       (SELECT body FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message,
       (SELECT created_at FROM messages WHERE conversation_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message_at,
       (SELECT count(*)::int FROM messages unread_messages
        WHERE unread_messages.conversation_id = c.id
          AND NOT unread_messages.is_system
          AND unread_messages.sender_id <> $1
          AND unread_messages.created_at > COALESCE(cp.last_read_at, '-infinity'::timestamptz)) AS unread_count
     FROM conversation_participants cp
     JOIN conversations c ON c.id = cp.conversation_id
     JOIN listings l ON l.id = c.listing_id
     JOIN reservations r ON r.id = c.reservation_id
     JOIN users guest ON guest.id = r.guest_id
     JOIN users host ON host.id = l.host_id
     WHERE cp.user_id = $1 ORDER BY c.updated_at DESC`,
    [req.userId],
  )
  res.json({ conversations: rows })
}))

app.get('/api/conversations/:conversationId/messages', requireAuth, validateUuidParam('conversationId'), asyncRoute(async (req, res) => {
  const participant = await pool.query(
    'SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2',
    [req.params.conversationId, req.userId],
  )
  if (!participant.rowCount) return res.status(404).json({ error: 'Conversation introuvable.' })
  await pool.query(
    'UPDATE conversation_participants SET last_read_at = now() WHERE conversation_id = $1 AND user_id = $2',
    [req.params.conversationId, req.userId],
  )
  await pool.query(
    `UPDATE messages SET status = 'read'
     WHERE conversation_id = $1 AND sender_id <> $2 AND NOT is_system AND status = 'sent'`,
    [req.params.conversationId, req.userId],
  )
  const { rows } = await pool.query(
    `SELECT m.id, m.sender_id, u.full_name AS sender_name, m.body, m.status, m.is_system, m.created_at,
      COALESCE((SELECT json_agg(json_build_object('id',a.id,'name',a.name,'mime',a.mime,'size',a.size)) FROM message_attachments ma JOIN scheduled_attachments a ON a.id=ma.attachment_id WHERE ma.message_id=m.id),'[]') AS attachments
     FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.conversation_id = $1 ORDER BY m.created_at`,
    [req.params.conversationId],
  )
  res.json({ messages: rows })
}))

const messageSchema = z.object({ body: z.string().trim().min(1).max(5000) })
const allowedMessageTags = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 's', 'br', 'p', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'h1', 'h2', 'h3', 'span'])
function sanitizeMessageHtml(value) {
  return value
    .replace(/<!--[^]*?-->/g, '')
    .replace(/<(script|style|iframe|object|embed|form|svg|math)[^>]*>[^]*?<\/\1\s*>/gi, '')
    .replace(/<([a-z][a-z0-9]*)\b([^>]*)>/gi, (full, tag, rawAttributes) => {
      const normalizedTag = tag.toLowerCase()
      if (!allowedMessageTags.has(normalizedTag)) return ''
      if (normalizedTag === 'br') return '<br>'
      if (normalizedTag !== 'a') return `<${normalizedTag}>`
      const hrefMatch = rawAttributes.match(/\bhref\s*=\s*["']([^"']+)["']/i)
      const href = hrefMatch?.[1].trim() ?? ''
      if (!/^(https?:|mailto:)/i.test(href)) return '<a>'
      return `<a href="${href.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer">`
    })
    .replace(/<\/([a-z][a-z0-9]*)\s*>/gi, (full, tag) => allowedMessageTags.has(tag.toLowerCase()) ? `</${tag.toLowerCase()}>` : '')
}
app.post('/api/conversations/:conversationId/messages', requireAuth, validateUuidParam('conversationId'), validate(messageSchema), asyncRoute(async (req, res) => {
  const body = sanitizeMessageHtml(req.body.body)
  if (!body.replace(/<[^>]*>/g, '').trim()) return res.status(400).json({ error: 'Le message ne peut pas être vide.' })
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rowCount } = await client.query(
      'SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2 FOR SHARE',
      [req.params.conversationId, req.userId],
    )
    if (!rowCount) {
      await client.query('ROLLBACK')
      return res.status(404).json({ error: 'Conversation introuvable.' })
    }
    const { rows } = await client.query(
      `INSERT INTO messages (conversation_id, sender_id, body)
       VALUES ($1, $2, $3) RETURNING id, conversation_id, sender_id, body, status, created_at`,
       [req.params.conversationId, req.userId, body],
    )
    await client.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [req.params.conversationId])
    await client.query(
      `INSERT INTO notifications (user_id, kind, payload)
       SELECT user_id, 'new_message', jsonb_build_object('conversationId', $1::text, 'messageId', $2::text)
       FROM conversation_participants WHERE conversation_id = $1::uuid AND user_id <> $3::uuid`,
      [req.params.conversationId, rows[0].id, req.userId],
    )
    await client.query('COMMIT')
    res.status(201).json({ message: rows[0] })
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}))

app.patch('/api/conversations/:conversationId/messages/:messageId', requireAuth, validateUuidParam('conversationId'), validateUuidParam('messageId'), validate(messageSchema), asyncRoute(async (req, res) => {
  const body = sanitizeMessageHtml(req.body.body)
  if (!body.replace(/<[^>]*>/g, '').trim() || body.length > 5000) return res.status(400).json({ error: 'Message vide ou trop long.' })
  const { rows } = await pool.query(
    `UPDATE messages m SET body=$4 WHERE m.id=$1 AND m.conversation_id=$2 AND m.sender_id=$3 AND NOT m.is_system
     AND EXISTS (SELECT 1 FROM conversation_participants WHERE conversation_id=$2 AND user_id=$3)
     RETURNING m.id, m.body`,
    [req.params.messageId, req.params.conversationId, req.userId, body],
  )
  if (!rows[0]) return res.status(404).json({ error: 'Message introuvable ou non modifiable.' })
  res.json({ message: rows[0] })
}))

app.delete('/api/conversations/:conversationId/messages/:messageId', requireAuth, validateUuidParam('conversationId'), validateUuidParam('messageId'), asyncRoute(async (req, res) => {
  const result = await pool.query(
    `DELETE FROM messages m WHERE m.id=$1 AND m.conversation_id=$2 AND m.sender_id=$3 AND NOT m.is_system
     AND EXISTS (SELECT 1 FROM conversation_participants WHERE conversation_id=$2 AND user_id=$3) RETURNING m.id`,
    [req.params.messageId, req.params.conversationId, req.userId],
  )
  if (!result.rowCount) return res.status(404).json({ error: 'Message introuvable ou non supprimable.' })
  res.status(204).end()
}))

const reviewSchema = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  body: z.string().trim().min(5).max(3000),
})
app.post('/api/bookings/:bookingId/review', requireAuth, validateUuidParam('bookingId'), validate(reviewSchema), asyncRoute(async (req, res) => {
  try {
    const { rows } = await pool.query(
      `INSERT INTO reviews (reservation_id, listing_id, reviewer_id, rating, body)
       SELECT r.id, r.listing_id, r.guest_id, $3, $4
       FROM reservations r
       WHERE r.id = $1 AND r.guest_id = $2 AND r.status IN ('confirmed', 'completed') AND r.check_out <= CURRENT_DATE
       RETURNING id, reservation_id, listing_id, reviewer_id, rating, body, created_at`,
      [req.params.bookingId, req.userId, req.body.rating, req.body.body],
    )
    if (!rows.length) return res.status(409).json({ error: 'Un avis est possible après un séjour terminé.' })
    res.status(201).json({ review: rows[0] })
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'Un avis a déjà été publié pour ce séjour.' })
    throw error
  }
}))

app.get('/api/listings/:listingId/reviews', validateUuidParam('listingId'), asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, r.rating, r.body, r.host_response, r.created_at, u.full_name AS reviewer_name
     FROM reviews r JOIN users u ON u.id = r.reviewer_id
     WHERE r.listing_id = $1 ORDER BY r.created_at DESC`,
    [req.params.listingId],
  )
  res.json({ reviews: rows })
}))

const scheduledMessagesTimer = registerScheduledMessages(app, requireAuth, requireSuperhost, asyncRoute, sanitizeMessageHtml)
registerHostBookings(app,requireAuth,asyncRoute)
registerPayouts(app, requireAuth, requireSuperhost, asyncRoute)
financialReportingService = registerFinancialRoutes(app, requireAuth, asyncRoute, {getStripe:()=>stripe})
registerPricingAdminRoutes(app, requireAuth, requireSuperhost, asyncRoute)
registerBillingRoutes(app, requireAuth, requireSuperhost, asyncRoute)
registerAccountPaymentRoutes(app, requireAuth, asyncRoute, () => stripe)
registerAccountTaxRoutes(app, requireAuth, asyncRoute)
payoutVerificationService = registerPayoutVerification(app, requireAuth, requireSuperhost, asyncRoute, {getStripe:()=>stripe,notify:async(userId,simulated,amountCents)=>{
  const user=(await pool.query('SELECT email FROM users WHERE id=$1',[userId])).rows[0]
  return user ? payoutVerificationNotice({to:user.email,simulated,amountCents}) : false
}})
registerInvoiceAccessRoute(app, asyncRoute)
registerCalendarRoutes(app, requireAuth, asyncRoute)
const calendarWorkerTimer = startCalendarWorker()
export async function stopBackgroundTasksForTests() {
  if (process.env.NODE_ENV !== 'test') throw new Error('Test-only shutdown refused')
  clearInterval(reservationExpiryTimer)
  clearInterval(scheduledMessagesTimer)
  clearInterval(calendarWorkerTimer)
  await initialReservationExpiry
}
app.use('/api', (_req, res) => res.status(404).json({ error: 'Route API introuvable.' }))

app.use(express.static(distDirectory, { index: false, maxAge: 0 }))
app.get('/{*path}', (_req, res) => res.sendFile(join(distDirectory, 'index.html')))

app.use((error, _req, res, _next) => {
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'Informations invalides.', details: error.issues.map(({ path, message }) => ({ field: path.join('.'), message })) })
  if ([400, 404, 409, 422].includes(error.statusCode)) return res.status(error.statusCode).json({ error: error.message })
  if (error.code === 'TOURIST_TAX_CONFIGURATION') return res.status(422).json({ error: error.message })
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Corps JSON invalide.' })
  console.error('API request failed:', { code: error.code ?? 'api_error', message: error.message })
  res.status(500).json({ error: 'Une erreur serveur est survenue.' })
})

if (process.env.APP_ENV === 'production') {
  const initialized = await pool.query("SELECT to_regclass('public.production_initialization') AS marker")
  if (!initialized.rows[0].marker || !(await pool.query('SELECT 1 FROM production_initialization WHERE id=true')).rowCount) {
    clearInterval(reservationExpiryTimer)
    clearInterval(scheduledMessagesTimer)
    clearInterval(calendarWorkerTimer)
    await initialReservationExpiry
    await pool.end()
    throw new Error('Production database initialization is required before serving traffic')
  }
}

const server = process.env.NODE_ENV === 'test' && process.env.STAYCRAFT_TEST_NO_LISTEN === '1' ? null : app.listen(port, () => {
  console.log(`Foyaltoloman API listening on http://localhost:${port}`)
})

async function shutdown() {
  clearInterval(reservationExpiryTimer)
  clearInterval(scheduledMessagesTimer)
  clearInterval(calendarWorkerTimer)
  server?.close()
  await pool.end()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
