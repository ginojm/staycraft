import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { decryptUrl, encryptUrl, exportCalendar, fetchCalendar, hashToken, isPublicAddress, parseCalendar, resolvePublicAddress, validateCalendarUrl } from './calendar-ical.js'

const calendar = (events) => `BEGIN:VCALENDAR\nVERSION:2.0\n${events.join('\n')}\nEND:VCALENDAR`
const event = (uid, start, end, extra = '') => `BEGIN:VEVENT\nUID:${uid}\nDTSTART;VALUE=DATE:${start}\nDTEND;VALUE=DATE:${end}\n${extra}END:VEVENT`

test('iCalendar imports events, duplicate revisions, cancellations and empty feeds', () => {
  const parsed = parseCalendar(calendar([
    event('airbnb-a', '20350110', '20350112', 'SEQUENCE:1\n'),
    event('airbnb-a', '20350111', '20350113', 'SEQUENCE:2\n'),
    event('booking-b', '20350201', '20350202', 'STATUS:CANCELLED\n'),
  ]))
  assert.deepEqual(parsed, [
    { uid: 'airbnb-a', checkIn: '2035-01-11', checkOut: '2035-01-13', cancelled: false },
    { uid: 'booking-b', checkIn: '2035-02-01', checkOut: '2035-02-02', cancelled: true },
  ])
  assert.deepEqual(parseCalendar(calendar([])), [])
  assert.deepEqual(parseCalendar(calendar(['BEGIN:VEVENT\nUID:cancel-only\nSTATUS:CANCELLED\nEND:VEVENT'])), [{ uid: 'cancel-only', checkIn: null, checkOut: null, cancelled: true }])
  assert.throws(() => parseCalendar('not a calendar'), /Invalid/)
  assert.throws(() => parseCalendar(calendar([event('repeat', '20350110', '20350112', 'RRULE:FREQ=DAILY\n')])), /Recurring/)
})

test('time zones and exclusive DTEND are respected', () => {
  const timed = calendar(['BEGIN:VEVENT\nUID:timed\nDTSTART:20350111T010000Z\nDTEND:20350111T040000Z\nEND:VEVENT'])
  assert.deepEqual(parseCalendar(timed, 'America/Martinique'), [{ uid: 'timed', checkIn: '2035-01-10', checkOut: '2035-01-11', cancelled: false }])
  assert.deepEqual(parseCalendar(timed, 'Europe/Paris'), [{ uid: 'timed', checkIn: '2035-01-11', checkOut: '2035-01-12', cancelled: false }])
})

test('export is private, stable, and never re-exports imported events', () => {
  const periods = [{ id: 'reservation-1', source: 'reservation', checkIn: '2035-01-10', checkOut: '2035-01-12' }]
  const result = exportCalendar('listing-1', periods)
  assert.match(result, /UID:reservation-reservation-1@staycraft/)
  assert.match(result, /DTEND;VALUE=DATE:20350112/)
  assert.doesNotMatch(result, /guest|email|price|airbnb/i)
  assert.equal(parseCalendar(result).length, 1)
  assert.equal(hashToken('one'), hashToken('one'))
  assert.notEqual(hashToken('one'), hashToken('two'))
})

test('import URL encryption and SSRF checks', async () => {
  process.env.CALENDAR_URL_ENCRYPTION_KEY = randomBytes(32).toString('hex')
  const original = 'https://calendar.example.com/feed?secret=private'
  const ciphertext = encryptUrl(original)
  assert.ok(!ciphertext.includes('secret'))
  assert.equal(decryptUrl(ciphertext), original)
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', 'fc00::1', '::ffff:127.0.0.1']) assert.equal(isPublicAddress(address), false, address)
  assert.equal(isPublicAddress('8.8.8.8'), true)
  for (const url of ['http://calendar.example.com/a', 'https://127.0.0.1/a', 'https://2130706433/a', 'https://localhost/a', 'https://calendar.example.com:8443/a']) assert.throws(() => validateCalendarUrl(url))
  await assert.rejects(resolvePublicAddress('calendar.example.com', async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]), /non-public/)
})

test('fetch pins validated DNS address and refuses redirects without following them', async () => {
  let lookupAddress
  const request = (_url, options, callback) => {
    options.lookup('calendar.example.com', {}, (_error, address) => { lookupAddress = address })
    const req = new EventEmitter()
    req.end = () => {
      const response = new EventEmitter()
      response.statusCode = 302
      response.headers = { location: 'http://127.0.0.1/secrets' }
      response.resume = () => {}
      queueMicrotask(() => callback(response))
    }
    return req
  }
  await assert.rejects(fetchCalendar('https://calendar.example.com/not-ics', { resolver: async () => [{ address: '8.8.8.8', family: 4 }], request }), /HTTP 302/)
  assert.equal(lookupAddress, '8.8.8.8')
})

test('HTTP 429 and 304 retain retry and cache semantics', async () => {
  const resolver = async () => [{ address: '8.8.8.8', family: 4 }]
  const responseFor = (statusCode, headers = {}) => (_url, _options, callback) => {
    const req = new EventEmitter()
    req.end = () => {
      const response = new EventEmitter()
      response.statusCode = statusCode
      response.headers = headers
      response.resume = () => {}
      queueMicrotask(() => callback(response))
    }
    return req
  }
  await assert.rejects(fetchCalendar('https://calendar.example.com/feed', { resolver, request: responseFor(429, { 'retry-after': '120' }) }), (error) => error.status === 429 && error.retryAfter === '120')
  assert.deepEqual(await fetchCalendar('https://calendar.example.com/feed', { resolver, request: responseFor(304), etag: 'etag' }), { unchanged: true })
})
