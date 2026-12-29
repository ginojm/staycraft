import { createCipheriv, createHash, randomBytes } from 'node:crypto'

function encryptionKey() {
  const configured = process.env.PAYMENT_DATA_ENCRYPTION_KEY || process.env.JWT_SECRET
  if (!configured) throw new Error('PAYMENT_DATA_ENCRYPTION_KEY est requis pour chiffrer les coordonnées bancaires.')
  return createHash('sha256').update(configured).digest()
}

export function encryptPaymentData(value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv)
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return `${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${ciphertext.toString('base64url')}`
}
