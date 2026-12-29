import test from 'node:test'
import assert from 'node:assert/strict'
import { calculateQuote, eurosToCents, selectNightlyRate } from './pricing-engine.js'

const listing = { id: '00000000-0000-4000-8000-000000000001', price_per_night: '100.00', cleaning_fee: '60.00' }

test('billing VAT enters the paid total and is frozen independently of tourist tax', () => {
  const quote = calculateQuote({ listing, checkIn: '2027-01-10', checkOut: '2027-01-14', guests: 2, billingVatRateBps: 850, platformSettings: { enabled: true, traveler_rate_bps: 1200, host_rate_bps: 0, vat_rate_bps: 0, commission_model: 'traveler_only' }, taxProfile: { enabled: true }, taxRule: { id: 'tax-1', amount_cents_per_person_night: 200 } })
  assert.equal(quote.totals.vatCents, 4318)
  assert.equal(quote.totals.touristTaxCents, 1600)
  assert.equal(quote.totals.travelerTotalCents, 56718)
  assert.deepEqual(quote.input.billingVat, { rateBps: 850, amountCents: 4318, addedToTotal: true })
})

test('pricing engine returns the documented 4-night total in integer cents', () => {
  const quote = calculateQuote({
    listing,
    checkIn: '2027-01-10',
    checkOut: '2027-01-14',
    guests: 2,
    requestedAddons: [],
    platformSettings: { enabled: true, commission_model: 'traveler_only', traveler_rate_bps: 1200, host_rate_bps: 0, vat_rate_bps: 0 },
    taxProfile: { enabled: true },
    taxRule: { id: 'tax-1', amount_cents_per_person_night: 200 },
  })
  assert.equal(quote.totals.grossLodgingCents, 40000)
  assert.equal(quote.totals.cleaningCents, 6000)
  assert.equal(quote.totals.serviceFeeCents, 4800)
  assert.equal(quote.totals.touristTaxCents, 1600)
  assert.equal(quote.totals.travelerTotalCents, 52400)
})

test('pricing engine applies listing rules by priority and never uses floating point money', () => {
  assert.equal(eurosToCents('19.99'), 1999)
  const result = selectNightlyRate(10000, [
    { id: 'season', rule_type: 'season', starts_on: '2027-01-01', ends_on: '2027-01-31', amount_cents: 13000, priority: 2, enabled: true },
    { id: 'date', rule_type: 'date', starts_on: '2027-01-10', ends_on: '2027-01-10', amount_cents: 15000, priority: 5, enabled: true },
  ], '2027-01-10', 1)
  assert.deepEqual(result, { cents: 15000, ruleId: 'date' })
})

test('tourist tax enabled without a validated rule fails explicitly', () => {
  assert.throws(() => calculateQuote({
    listing,
    checkIn: '2027-01-10',
    checkOut: '2027-01-14',
    guests: 2,
    requestedAddons: [],
    platformSettings: { enabled: false },
    taxProfile: { enabled: true },
  }), /Tourist tax configuration/)
})
