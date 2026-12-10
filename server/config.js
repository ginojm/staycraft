export const parseBoolean = (value, fallback) => {
  if (value === undefined || value === '') return fallback
  if (['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())) return true
  if (['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase())) return false
  throw new Error('Invalid boolean environment value')
}

export function resolveConfig(env = process.env) {
  const appEnv = env.APP_ENV || 'development'
  if (!['development', 'staging', 'production'].includes(appEnv)) throw new Error('Invalid APP_ENV')
  const stripeMode = env.STRIPE_MODE || 'disabled'
  if (!['disabled', 'test', 'live'].includes(stripeMode)) throw new Error('Invalid STRIPE_MODE')
  const enableStripePayments = parseBoolean(env.ENABLE_STRIPE_PAYMENTS, false)
  const enableScheduledMessages = parseBoolean(env.ENABLE_SCHEDULED_MESSAGES, false)
  const enablePayouts = parseBoolean(env.ENABLE_PAYOUTS, false)
  const enableAirbnbSync = parseBoolean(env.ENABLE_AIRBNB_SYNC, false)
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
  return { appEnv, stripeMode, enableStripePayments, enableScheduledMessages, enablePayouts, enableAirbnbSync }
}

const config = resolveConfig()
export const isStaging = config.appEnv === 'staging'
export const trustedProxy = process.env.TRUSTED_PROXY_IP?.trim() || ''
export const { stripeMode, enableStripePayments, enableScheduledMessages, enablePayouts, enableAirbnbSync } = config
export const privilegedRoles = new Set(['admin', 'superhost'])

export function isPrivilegedUser(user) {
  return Boolean(user?.is_active && user?.email_verified_at && privilegedRoles.has(user.role))
}

export function isStripeEventAllowed(event, settings = config) {
  return settings.stripeMode !== 'disabled' && event?.livemode === (settings.stripeMode === 'live')
}
