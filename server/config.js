export const parseBoolean = (value, fallback) => {
  if (value === undefined || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase())
}

export const isStaging = process.env.APP_ENV === 'staging'
export const trustedProxy = process.env.TRUSTED_PROXY_IP?.trim() || ''
export const enableScheduledMessages = parseBoolean(process.env.ENABLE_SCHEDULED_MESSAGES, !isStaging)
export const enablePayouts = parseBoolean(process.env.ENABLE_PAYOUTS, !isStaging)
export const privilegedRoles = new Set(['admin', 'superhost'])

export function isPrivilegedUser(user) {
  return Boolean(user?.is_active && user?.email_verified_at && privilegedRoles.has(user.role))
}

export function isStripeEventAllowed(event) {
  return !isStaging || event?.livemode === false
}
