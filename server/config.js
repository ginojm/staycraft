export const parseBoolean = (value, fallback) => {
  if (value === undefined || value === '') return fallback
  if (['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())) return true
  if (['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase())) return false
  throw new Error('Invalid boolean environment value')
}

export function parseScheduledConfirmationsNotBefore(value) {
  if (value === undefined || value === '') return null
  const raw = String(value).trim()
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(raw)) {
    throw new Error('Invalid SCHEDULED_CONFIRMATIONS_NOT_BEFORE: expected an ISO 8601 UTC timestamp ending in Z')
  }
  const parsed = new Date(raw)
  const normalized = raw.replace(/\.([0-9]+)Z$/, (_, fraction) => `.${fraction.padEnd(3, '0')}Z`).replace(/T(\d{2}:\d{2}:\d{2})Z$/, 'T$1.000Z')
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== normalized) {
    throw new Error('Invalid SCHEDULED_CONFIRMATIONS_NOT_BEFORE: invalid calendar date')
  }
  return parsed.toISOString()
}

export function resolveConfig(env = process.env) {
  const appEnv = env.APP_ENV || 'development'
  if (!['development', 'staging', 'production'].includes(appEnv)) throw new Error('Invalid APP_ENV')
  const stripeMode = env.STRIPE_MODE || 'disabled'
  if (!['disabled', 'test', 'live'].includes(stripeMode)) throw new Error('Invalid STRIPE_MODE')
  const enableStripePayments = parseBoolean(env.ENABLE_STRIPE_PAYMENTS, false)
  const enableScheduledMessages = parseBoolean(env.ENABLE_SCHEDULED_MESSAGES, false)
  const scheduledConfirmationsNotBefore = parseScheduledConfirmationsNotBefore(env.SCHEDULED_CONFIRMATIONS_NOT_BEFORE)
  const scheduledConfirmationConfigError = appEnv === 'production' && enableScheduledMessages && !scheduledConfirmationsNotBefore
    ? 'SCHEDULED_CONFIRMATIONS_NOT_BEFORE is required when scheduled messages are enabled in production'
    : null
  const enablePayouts = parseBoolean(env.ENABLE_PAYOUTS, false)
  const enableAirbnbSync = parseBoolean(env.ENABLE_AIRBNB_SYNC, false)
  const enableCalendarSync = parseBoolean(env.ENABLE_CALENDAR_SYNC, false)
  const numberSetting = (name, fallback, min, max) => {
    const raw = env[name]
    const value = raw === undefined || raw === '' ? fallback : Number(raw)
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`)
    return value
  }
  const calendarSync = {
    enabled: enableCalendarSync,
    intervalMinutes: numberSetting('CALENDAR_SYNC_INTERVAL_MINUTES', 15, 5, 1440),
    timeoutMs: numberSetting('CALENDAR_SYNC_TIMEOUT_MS', 15000, 1000, 60000),
    lookaheadDays: numberSetting('CALENDAR_SYNC_LOOKAHEAD_DAYS', 730, 1, 3650),
    maxRetries: numberSetting('CALENDAR_SYNC_MAX_RETRIES', 3, 0, 10),
    concurrency: numberSetting('CALENDAR_SYNC_CONCURRENCY', 3, 1, 20),
    staleAfterMinutes: numberSetting('CALENDAR_SYNC_STALE_AFTER_MINUTES', 360, 15, 43200),
    maxFileBytes: numberSetting('CALENDAR_SYNC_MAX_FILE_BYTES', 2097152, 1024, 10485760),
  }
  if (enableCalendarSync && !env.CALENDAR_URL_ENCRYPTION_KEY?.match(/^[a-fA-F0-9]{64}$/)) throw new Error('CALENDAR_URL_ENCRYPTION_KEY must be 32 random bytes in hex when calendar sync is enabled')
  if (appEnv === 'staging' && stripeMode === 'live') throw new Error('Stripe live forbidden in staging')
  if (stripeMode === 'live' && appEnv !== 'production') throw new Error('Stripe live requires production')
  if (enableStripePayments && stripeMode === 'disabled') throw new Error('Stripe payments require an explicit mode')
  if (enablePayouts && (!enableStripePayments || stripeMode === 'disabled')) throw new Error('Payout accounting requires enabled Stripe payments')
  if (appEnv === 'production') {
    if (!['implicit', 'starttls'].includes(env.SMTP_TLS_MODE) || !env.SMTP_HOST || env.SMTP_HOST === 'mailpit' ||
        !env.SMTP_USER || !env.SMTP_PASSWORD || !env.SMTP_FROM || env.SMTP_FROM.includes('.local')) {
      throw new Error('Production requires authenticated TLS SMTP with a non-local sender')
    }
  }
  if (env.SMTP_TLS_MODE && !['disabled', 'implicit', 'starttls'].includes(env.SMTP_TLS_MODE)) throw new Error('Invalid SMTP_TLS_MODE')
  if (stripeMode !== 'disabled') {
    const suffix = stripeMode === 'live' ? 'live' : 'test'
    if (!env.STRIPE_SECRET_KEY?.startsWith(`sk_${suffix}_`) && !env.STRIPE_SECRET_KEY?.startsWith(`rk_${suffix}_`)) throw new Error('Stripe secret key does not match mode')
    if (!env.STRIPE_PUBLISHABLE_KEY?.startsWith(`pk_${suffix}_`)) throw new Error('Stripe publishable key does not match mode')
    if (!env.STRIPE_WEBHOOK_SECRET?.startsWith('whsec_')) throw new Error('Stripe webhook secret required')
  }
  return { appEnv, stripeMode, enableStripePayments, enableScheduledMessages, scheduledConfirmationsNotBefore, scheduledConfirmationConfigError, enablePayouts, enableAirbnbSync, calendarSync }
}

const config = resolveConfig()
export const isStaging = config.appEnv === 'staging'
export const trustedProxy = process.env.TRUSTED_PROXY_IP?.trim() || ''
export const { stripeMode, enableStripePayments, enableScheduledMessages, scheduledConfirmationsNotBefore, scheduledConfirmationConfigError, enablePayouts, enableAirbnbSync } = config
export const calendarSync = config.calendarSync
export const privilegedRoles = new Set(['admin', 'superhost'])
// Canonical business profile: Superhôte is the UI label for technical role admin.
// privilegedRoles above remains a legacy compatibility policy in other modules.
export const superhostRole = 'admin'
export function isSuperhostUser(user) {
  return Boolean(user?.is_active && user?.email_verified_at && user.role === superhostRole)
}

export function isPrivilegedUser(user) {
  return Boolean(user?.is_active && user?.email_verified_at && privilegedRoles.has(user.role))
}

export function isStripeEventAllowed(event, settings = config) {
  return settings.stripeMode !== 'disabled' && event?.livemode === (settings.stripeMode === 'live')
}
