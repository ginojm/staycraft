import ICAL from 'ical.js'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import dns from 'node:dns/promises'
import https from 'node:https'
import ipaddr from 'ipaddr.js'
import { calendarSync } from './config.js'
import { dateOnly } from './calendar-availability.js'

export const hashToken = (token) => createHash('sha256').update(token).digest('hex')

function encryptionKey() {
  const key = process.env.CALENDAR_URL_ENCRYPTION_KEY
  if (!key?.match(/^[a-fA-F0-9]{64}$/)) throw new Error('Calendar URL encryption key unavailable')
  return Buffer.from(key, 'hex')
}

export function encryptUrl(value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64')
}

export function decryptUrl(value) {
  const data = Buffer.from(value, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12))
  decipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
}

export function validateCalendarUrl(input) {
  if (typeof input !== 'string' || input.length > 2048) throw new Error('Invalid calendar URL')
  let url
  try { url = new URL(input) } catch { throw new Error('Invalid calendar URL') }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !url.hostname || ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new Error('Only public HTTPS calendar URLs on port 443 are allowed')
  }
  if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local') || !url.hostname.includes('.')) {
    throw new Error('Only public HTTPS calendar URLs are allowed')
  }
  return url
}

export function isPublicAddress(address) {
  try {
    const parsed = ipaddr.process(address)
    return parsed.range() === 'unicast'
  } catch { return false }
}

export async function resolvePublicAddress(hostname, resolver = dns.lookup) {
  const records = await resolver(hostname, { all: true, verbatim: true })
  if (!records.length || records.some(({ address }) => !isPublicAddress(address))) throw new Error('Calendar host resolved to a non-public IP')
  return records[0]
}

export async function fetchCalendar(input, { etag, lastModified, resolver = dns.lookup, request = https.request } = {}) {
  const url = validateCalendarUrl(input)
  const pinned = await resolvePublicAddress(url.hostname, resolver)
  return new Promise((resolve, reject) => {
    let settled = false
    let deadline
    const fail = (error) => { if (!settled) { settled = true; clearTimeout(deadline); reject(error) } }
    const req = request(url, {
      method: 'GET',
      agent: false,
      family: pinned.family,
      autoSelectFamily: false,
      timeout: calendarSync.timeoutMs,
      headers: { Accept: 'text/calendar', 'Accept-Encoding': 'identity', ...(etag ? { 'If-None-Match': etag } : {}), ...(lastModified ? { 'If-Modified-Since': lastModified } : {}) },
      lookup: (_host, options, callback) => options.all
        ? callback(null, [pinned])
        : callback(null, pinned.address, pinned.family),
      servername: url.hostname,
      rejectUnauthorized: true,
    }, (response) => {
      const status = response.statusCode || 0
      if (status === 304) { response.resume(); settled = true; clearTimeout(deadline); resolve({ unchanged: true }); return }
      if (status !== 200 || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
        response.resume()
        const error = new Error(`Calendar HTTP ${status}`)
        error.status = status
        error.retryAfter = response.headers['retry-after']
        fail(error)
        return
      }
      let size = 0
      const chunks = []
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > calendarSync.maxFileBytes) { req.destroy(new Error('Calendar exceeds maximum file size')); return }
        chunks.push(chunk)
      })
      response.on('error', fail)
      response.on('end', () => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        resolve({ body: Buffer.concat(chunks).toString('utf8'), etag: response.headers.etag || null, lastModified: response.headers['last-modified'] || null })
      })
    })
    deadline = setTimeout(() => req.destroy(new Error('Calendar request timed out')), calendarSync.timeoutMs)
    deadline.unref()
    req.on('timeout', () => req.destroy(new Error('Calendar request timed out')))
    req.on('error', fail)
    req.end()
  })
}

function localParts(instant, timezone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value]))
  return { date: `${values.year}-${values.month}-${values.day}`, midnight: values.hour === '00' && values.minute === '00' && values.second === '00' }
}

function nextDay(value) {
  const date = new Date(`${value}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}

export function parseCalendar(body, timezone = 'Europe/Paris') {
  if (typeof body !== 'string' || body.length > calendarSync.maxFileBytes || !body.includes('BEGIN:VCALENDAR') || !body.includes('END:VCALENDAR')) throw new Error('Invalid iCalendar document')
  if (body.split('\n').length > 100000) throw new Error('Calendar exceeds complexity limit')
  new Intl.DateTimeFormat('en', { timeZone: timezone })
  const root = new ICAL.Component(ICAL.parse(body))
  if (root.name !== 'vcalendar') throw new Error('Invalid iCalendar document')
  const components = root.getAllSubcomponents('vevent')
  if (components.length > 3000) throw new Error('Calendar exceeds event limit')
  const byUid = new Map()
  for (const component of components) {
    const event = new ICAL.Event(component)
    if (!event.uid || event.uid.length > 512) throw new Error('Calendar event missing UID')
    // Do not partially apply recurrence rules we cannot faithfully expand.
    if (event.isRecurring() || component.hasProperty('recurrence-id')) throw new Error('Recurring calendar events are not supported')
    const cancelled = component.getFirstPropertyValue('status')?.toUpperCase() === 'CANCELLED'
    const sequence = Number(component.getFirstPropertyValue('sequence') || 0)
    if ((!event.startDate || !event.endDate) && !cancelled) throw new Error('Calendar event missing dates')
    if ((!event.startDate || !event.endDate) && cancelled) {
      const previous = byUid.get(event.uid)
      if (!previous || sequence >= previous.sequence) byUid.set(event.uid, { uid: event.uid, checkIn: null, checkOut: null, cancelled: true, sequence })
      continue
    }
    const start = event.startDate.isDate ? event.startDate.toString().slice(0, 10) : localParts(event.startDate.toJSDate(), timezone).date
    const endPart = event.endDate.isDate ? { date: event.endDate.toString().slice(0, 10), midnight: true } : localParts(event.endDate.toJSDate(), timezone)
    const end = endPart.midnight ? endPart.date : nextDay(endPart.date)
    if (end <= start) throw new Error('Invalid calendar event range')
    const previous = byUid.get(event.uid)
    if (!previous || sequence >= previous.sequence) byUid.set(event.uid, { uid: event.uid, checkIn: start, checkOut: end, cancelled, sequence })
  }
  return [...byUid.values()].map(({ sequence, ...event }) => event)
}

const escapeText = (value) => String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll(',', '\\,').replaceAll(';', '\\;')
const stamp = (value) => dateOnly(value).replaceAll('-', '')

export function exportCalendar(listingId, periods) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//StayCraft//Channel Manager//FR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:StayCraft - Indisponibilites']
  for (const period of periods) {
    const uid = `${period.source}-${period.id}@staycraft`
    lines.push('BEGIN:VEVENT', `UID:${escapeText(uid)}`, `DTSTAMP:${new Date().toISOString().replaceAll('-', '').replaceAll(':', '').replace(/\.\d{3}Z$/, 'Z')}`, `DTSTART;VALUE=DATE:${stamp(period.checkIn)}`, `DTEND;VALUE=DATE:${stamp(period.checkOut)}`, 'SUMMARY:Indisponible', 'TRANSP:OPAQUE', 'END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  return `${lines.join('\r\n')}\r\n`
}
