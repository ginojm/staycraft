import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createVerificationToken, hashVerificationToken, verificationUrl } from './email-verification.js'

test('verification tokens are cryptographically random and only their SHA-256 digest is persisted', () => {
  const first = createVerificationToken()
  const second = createVerificationToken()
  assert.notEqual(first.token, second.token)
  assert.ok(Buffer.from(first.token, 'base64url').length >= 32)
  assert.equal(first.tokenHash, hashVerificationToken(first.token))
  assert.equal(first.tokenHash.length, 64)
  assert.notEqual(first.tokenHash, first.token)
})

test('verification links use the configured public URL and put the token in the fragment', () => {
  const previous = process.env.PUBLIC_APP_URL
  process.env.PUBLIC_APP_URL = 'https://staycraft.example.test'
  try {
    const url = new URL(verificationUrl('opaque-token'))
    assert.equal(url.origin, 'https://staycraft.example.test')
    assert.equal(url.pathname, '/')
    assert.equal(url.hash, '#verify_email=opaque-token')
    assert.equal(url.search, '')
  } finally {
    if (previous === undefined) delete process.env.PUBLIC_APP_URL
    else process.env.PUBLIC_APP_URL = previous
  }
})
