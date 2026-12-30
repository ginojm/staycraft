import { test } from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'

process.env.APP_ENV = 'staging'
const config = await import('./config.js?security-tests')

test('staging disables automatic messages and payouts by default', () => {
  assert.equal(config.enableScheduledMessages, false)
  assert.equal(config.enablePayouts, false)
})

test('scheduled confirmation activation is a persistent UTC instant', () => {
  const productionMail = { SMTP_HOST: 'smtp.example.org', SMTP_TLS_MODE: 'starttls', SMTP_USER: 'sender', SMTP_PASSWORD: 'placeholder', SMTP_FROM: 'StayCraft <hello@example.org>' }
  assert.equal(config.parseScheduledConfirmationsNotBefore('2026-12-22T15:00:00Z'), '2026-12-22T15:00:00.000Z')
  assert.equal(config.resolveConfig({ APP_ENV: 'staging', SCHEDULED_CONFIRMATIONS_NOT_BEFORE: '' }).scheduledConfirmationsNotBefore, null)
  assert.equal(config.resolveConfig({ APP_ENV: 'production', ENABLE_SCHEDULED_MESSAGES: 'false', ...productionMail }).scheduledConfirmationConfigError, null)
  assert.match(config.resolveConfig({ APP_ENV: 'production', ENABLE_SCHEDULED_MESSAGES: 'true', ...productionMail }).scheduledConfirmationConfigError, /required/)
  assert.equal(config.resolveConfig({ APP_ENV: 'production', ENABLE_SCHEDULED_MESSAGES: 'true', SCHEDULED_CONFIRMATIONS_NOT_BEFORE: '2026-12-22T15:00:00Z', ...productionMail }).scheduledConfirmationConfigError, null)
  assert.throws(() => config.parseScheduledConfirmationsNotBefore('2026-12-22T15:00:00+00:00'))
  assert.throws(() => config.parseScheduledConfirmationsNotBefore('2026-02-30T15:00:00Z'))
})

test('reverse proxy configuration is an explicit value and never boolean true', () => {
  assert.notEqual(config.trustedProxy, true)
  assert.equal(config.parseBoolean('true', false), true)
  assert.equal(config.parseBoolean('false', true), false)
})

test('verified active privileged accounts are authorized', () => {
  assert.equal(config.isPrivilegedUser({ role: 'admin', is_active: true, email_verified_at: new Date() }), true)
  assert.equal(config.isPrivilegedUser({ role: 'superhost', is_active: true, email_verified_at: new Date() }), true)
})

test('ordinary, inactive, or unverified accounts are refused', () => {
  assert.equal(config.isPrivilegedUser({ role: 'user', is_active: true, email_verified_at: new Date() }), false)
  assert.equal(config.isPrivilegedUser({ role: 'admin', is_active: false, email_verified_at: new Date() }), false)
  assert.equal(config.isPrivilegedUser({ role: 'admin', is_active: true, email_verified_at: null }), false)
})

test('functional Superhôte maps exclusively to active verified technical admin',()=>{
  assert.equal(config.superhostRole,'admin')
  assert.equal(config.isSuperhostUser({role:'admin',is_active:true,email_verified_at:new Date()}),true)
  for(const role of ['superhost','host','user'])assert.equal(config.isSuperhostUser({role,is_active:true,email_verified_at:new Date()}),false)
  assert.equal(config.isSuperhostUser({role:'admin',is_active:false,email_verified_at:new Date()}),false)
  assert.equal(config.isSuperhostUser({role:'admin',is_active:true,email_verified_at:null}),false)
})

test('staging rejects live Stripe events', () => {
  assert.equal(config.isStripeEventAllowed({ livemode: false }), false)
  assert.equal(config.isStripeEventAllowed({ livemode: true }), false)
})

test('Stripe modes require explicit activation and matching keys', () => {
  const keys = { STRIPE_SECRET_KEY: 'sk_test_placeholder', STRIPE_PUBLISHABLE_KEY: 'pk_test_placeholder', STRIPE_WEBHOOK_SECRET: 'whsec_placeholder' }
  const mail = { SMTP_HOST: 'smtp.example.org', SMTP_TLS_MODE: 'starttls', SMTP_USER: 'sender', SMTP_PASSWORD: 'placeholder', SMTP_FROM: 'StayCraft <hello@example.org>' }
  assert.equal(config.resolveConfig({ APP_ENV: 'staging' }).stripeMode, 'disabled')
  assert.equal(config.resolveConfig({ APP_ENV: 'staging', STRIPE_MODE: 'test', ENABLE_STRIPE_PAYMENTS: 'true', ...keys }).enableStripePayments, true)
  const staging = config.resolveConfig({ APP_ENV: 'staging', STRIPE_MODE: 'test', ENABLE_STRIPE_PAYMENTS: 'true', ...keys })
  assert.equal(config.isStripeEventAllowed({ livemode: false }, staging), true)
  assert.equal(config.isStripeEventAllowed({ livemode: true }, staging), false)
  const reconciliationOnly = config.resolveConfig({ APP_ENV: 'staging', STRIPE_MODE: 'test', ENABLE_STRIPE_PAYMENTS: 'false', ...keys })
  assert.equal(reconciliationOnly.enableStripePayments, false)
  assert.equal(config.isStripeEventAllowed({ livemode: false }, reconciliationOnly), true)
  assert.throws(() => config.resolveConfig({ APP_ENV: 'staging', STRIPE_MODE: 'live', ENABLE_STRIPE_PAYMENTS: 'true', ...keys }))
  assert.throws(() => config.resolveConfig({ APP_ENV: 'production', STRIPE_MODE: 'live', ENABLE_STRIPE_PAYMENTS: 'true', ...mail, ...keys }))
  assert.equal(config.resolveConfig({ APP_ENV: 'production', STRIPE_MODE: 'live', ENABLE_STRIPE_PAYMENTS: 'true', ...mail, STRIPE_SECRET_KEY: 'sk_live_placeholder', STRIPE_PUBLISHABLE_KEY: 'pk_live_placeholder', STRIPE_WEBHOOK_SECRET: 'whsec_placeholder' }).stripeMode, 'live')
  const live = config.resolveConfig({ APP_ENV: 'production', STRIPE_MODE: 'live', ENABLE_STRIPE_PAYMENTS: 'true', ...mail, STRIPE_SECRET_KEY: 'sk_live_placeholder', STRIPE_PUBLISHABLE_KEY: 'pk_live_placeholder', STRIPE_WEBHOOK_SECRET: 'whsec_placeholder' })
  assert.equal(config.isStripeEventAllowed({ livemode: false }, live), false)
  assert.equal(config.isStripeEventAllowed({ livemode: true }, live), true)
  assert.equal(config.resolveConfig({ APP_ENV: 'production', ...mail }).enableStripePayments, false)
  assert.equal(config.resolveConfig({ APP_ENV: 'production', ...mail, SMTP_TLS_MODE: 'implicit' }).appEnv, 'production')
  assert.throws(() => config.resolveConfig({ APP_ENV: 'production', ...mail, SMTP_TLS_MODE: 'disabled' }))
  assert.throws(() => config.resolveConfig({ APP_ENV: 'production', ...keys }))
  assert.throws(() => config.resolveConfig({ ENABLE_PAYOUTS: 'maybe' }))
  assert.throws(() => config.resolveConfig({ ENABLE_STRIPE_PAYMENTS: 'true' }))
  assert.throws(() => config.resolveConfig({ ENABLE_PAYOUTS: 'true' }))
})

test('Stripe webhook signatures are required and cryptographically verified', () => {
  const stripe = new Stripe('sk_test_security_test_key')
  const payload = JSON.stringify({ id: 'evt_test', livemode: false, type: 'checkout.session.completed', data: { object: {} } })
  const secret = 'whsec_security_test_secret'
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret })
  assert.doesNotThrow(() => stripe.webhooks.constructEvent(payload, signature, secret))
  assert.throws(() => stripe.webhooks.constructEvent(payload, '', secret))
})

test('privilege elevation cannot be granted by the policy helper', () => {
  assert.equal(config.isPrivilegedUser({ role: 'user', is_active: true, email_verified_at: new Date() }), false)
})
