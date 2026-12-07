import { test } from 'node:test'
import assert from 'node:assert/strict'
import Stripe from 'stripe'

process.env.APP_ENV = 'staging'
const config = await import('./config.js?security-tests')

test('staging disables automatic messages and payouts by default', () => {
  assert.equal(config.enableScheduledMessages, false)
  assert.equal(config.enablePayouts, false)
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

test('staging rejects live Stripe events', () => {
  assert.equal(config.isStripeEventAllowed({ livemode: false }), true)
  assert.equal(config.isStripeEventAllowed({ livemode: true }), false)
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
