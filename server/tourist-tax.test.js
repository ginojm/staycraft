import test from 'node:test'
import assert from 'node:assert/strict'
import { selectTouristTaxRule } from './tourist-tax.js'
import { calculateQuote } from './pricing-engine.js'

const profile = { country_code: 'FR', commune: 'Fort-de-France', accommodation_category: 'meuble', stars: 3, enabled: true }
const rule = { ...profile, id: 'tax-3', status: 'validated', valid_from: '2027-01-01', valid_to: null, amount_cents_per_person_night: 200, unclassified: false }
const input = { listing: { id: 'listing', price_per_night: '100.00', cleaning_fee: '60.00' }, checkIn: '2027-01-10', checkOut: '2027-01-14', guests: 2, taxProfile: profile, taxRules: [rule], platformSettings: { enabled: true, traveler_rate_bps: 1200 } }

test('default tourist tax matches commune and classification, never another location or stars', () => {
  assert.equal(selectTouristTaxRule([{ ...rule, id: 'other', commune: 'Le Diamant' }, { ...rule, id: 'five', stars: 5 }, rule], profile, '2027-01-10').id, rule.id)
  assert.throws(() => selectTouristTaxRule([{ ...rule, commune: 'Le Diamant' }], profile, '2027-01-10'), /aucun tarif/)
  assert.throws(() => selectTouristTaxRule([{ ...rule, status: 'draft' }], profile, '2027-01-10'), /aucun tarif/)
  assert.throws(() => selectTouristTaxRule([rule, { ...rule, id: 'duplicate' }], profile, '2027-01-10'), /concurrents/)
})
test('classified default tax enters the 524 euro traveler total and records nightly tax snapshots', () => {
  const quote = calculateQuote(input)
  assert.equal(quote.totals.travelerTotalCents, 52400)
  assert.equal(quote.totals.touristTaxCents, 1600)
  assert.equal(quote.input.taxBreakdown.length, 4)
})
test('unclassified proportional tax uses lodging per occupant, respects cap and exempt occupants', () => {
  const taxProfile = { ...profile, stars: 0 }
  const taxRules = [{ ...rule, stars: 0, unclassified: true, amount_cents_per_person_night: null, percent_bps: 500, cap_cents_per_person_night: 200 }]
  assert.equal(calculateQuote({ ...input, taxProfile, taxRules }).totals.touristTaxCents, 1600)
  assert.equal(calculateQuote({ ...input, taxProfile, taxRules, taxableGuests: 1 }).totals.touristTaxCents, 800)
  assert.equal(calculateQuote({ ...input, taxProfile, taxRules, taxableGuests: 0 }).totals.touristTaxCents, 0)
  assert.throws(() => calculateQuote({ ...input, taxableGuests: 3 }), /assujettis/)
})
test('each night uses its period and palace never matches a five-star furnished rental', () => {
  const taxRules = [{ ...rule, valid_to: '2027-01-11' }, { ...rule, id: 'new', valid_from: '2027-01-12', amount_cents_per_person_night: 300 }]
  assert.equal(calculateQuote({ ...input, taxRules }).totals.touristTaxCents, 2000)
  assert.throws(() => selectTouristTaxRule([rule], { ...profile, accommodation_category: 'palace', stars: null }, '2027-01-10'), /aucun tarif/)
  assert.throws(() => calculateQuote({ ...input, taxRules: [{ ...rule, valid_to: '2027-01-11' }] }), /aucun tarif/)
})
