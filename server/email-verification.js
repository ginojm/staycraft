import { createHash, randomBytes } from 'node:crypto'

const configuredTtlHours = Number(process.env.EMAIL_VERIFICATION_TTL_HOURS || 24)
const configuredCooldownSeconds = Number(process.env.EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS || 60)
export const verificationTtlHours = Number.isFinite(configuredTtlHours) ? Math.max(1, configuredTtlHours) : 24
export const verificationResendCooldownSeconds = Number.isFinite(configuredCooldownSeconds) ? Math.max(30, configuredCooldownSeconds) : 60

export function createVerificationToken() {
  const token = randomBytes(32).toString('base64url')
  return { token, tokenHash: hashVerificationToken(token) }
}

export function hashVerificationToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function verificationUrl(token) {
  const baseUrl = process.env.PUBLIC_APP_URL || process.env.APP_BASE_URL
  if (!baseUrl) throw new Error('PUBLIC_APP_URL or APP_BASE_URL is required for email verification links.')
  const url = new URL('/', baseUrl)
  url.hash = new URLSearchParams({ verify_email: token }).toString()
  return url.toString()
}
