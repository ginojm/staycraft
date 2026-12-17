import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyListingData, copyableListingFields, slugifyListingTitle } from './host-listing.js'

test('listing duplication copies only explicitly selected safe fields', () => {
  const source = { title: 'Villa à la mer', category: 'Villa', city: 'Le Robert', region: 'Martinique', country: 'France', description: 'Description source', price_per_night: '120', cleaning_fee: '35', cover_image_url: 'https://example.test/source.jpg', address: 'secret address', wifi_network: 'secret wifi', wifi_password: 'secret password', amenities: ['Wi-Fi'] }
  const result = copyListingData(source, ['basics', 'description', 'pricing', 'photos', 'amenities'])
  assert.deepEqual(result, { title: 'Villa à la mer (copie)', category: 'Villa', location: 'Le Robert, Martinique, France', description: 'Description source', price: 120, cleaningFee: 35, image: 'https://example.test/source.jpg', amenities: ['Wi-Fi'] })
  assert.equal(result.address, undefined)
  assert.equal(result.wifiPassword, undefined)
})

test('listing duplication keeps caller overrides and exposes a finite allow-list', () => {
  assert.ok(copyableListingFields.includes('pricing'))
  assert.ok(!copyableListingFields.includes('reservations'))
  assert.ok(!copyableListingFields.includes('wifi'))
  const result = copyListingData({ title: 'Source', category: 'Villa', city: 'A', country: 'B' }, ['basics'], { title: 'Custom title' })
  assert.equal(result.title, 'Custom title')
  assert.equal(result.location, 'A, B')
})

test('listing slugs are stable, normalized and bounded', () => {
  assert.equal(slugifyListingTitle('Villa à la mer !'), 'villa-a-la-mer')
  assert.equal(slugifyListingTitle('!!!'), 'annonce')
  assert.ok(slugifyListingTitle('x'.repeat(200)).length <= 80)
})
