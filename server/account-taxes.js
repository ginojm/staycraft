import { z } from 'zod'
import { pool } from './db.js'
import { encryptPaymentData } from './secure-payment-data.js'
import { syncLeaseValidations } from './lease-validation.js'

const profileSchema = z.object({ legalName: z.string().trim().min(2).max(160), taxId: z.string().trim().max(80).nullable().optional(), country: z.string().trim().toUpperCase().length(2), hostTaxRegime: z.string().trim().max(120).nullable().optional(), socialSecurityMicroEnterprise: z.boolean().optional(), vatNumber: z.string().trim().max(80).nullable().optional() }).strict()
const masked = (value) => value ? value.slice(-4) : null

function profileFromRow(row) {
  if (!row) return null
  return { legalName: row.legal_name, taxIdLast4: row.tax_id_last4, country: row.country, hostTaxRegime: row.host_tax_regime, socialSecurityMicroEnterprise: row.social_security_micro_enterprise, socialSecurityUpdatedAt: row.social_security_updated_at, vatNumberLast4: row.vat_number_last4 }
}

export function registerAccountTaxRoutes(app, auth, route) {
  app.get('/api/account/taxes', auth, route(async (req, res) => {
    const profile = (await pool.query('SELECT * FROM account_tax_profiles WHERE user_id=$1', [req.userId])).rows[0] || null
    res.json({ profile: profileFromRow(profile), documents: [], withholding: { status: 'not_configured' } })
  }))

  app.patch('/api/account/taxes', auth, route(async (req, res) => {
    const data = profileSchema.parse(req.body)
    const taxId = data.taxId?.replace(/\s+/g, '').toUpperCase() || null
    const vatNumber = data.vatNumber?.replace(/\s+/g, '').toUpperCase() || null
    const result = await pool.query(`INSERT INTO account_tax_profiles
      (user_id,legal_name,tax_id_ciphertext,tax_id_last4,country,host_tax_regime,social_security_micro_enterprise,social_security_updated_at,vat_number_ciphertext,vat_number_last4)
      VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,false),CASE WHEN $7 IS NULL THEN NULL ELSE now() END,$8,$9)
      ON CONFLICT (user_id) DO UPDATE SET legal_name=EXCLUDED.legal_name,tax_id_ciphertext=COALESCE(EXCLUDED.tax_id_ciphertext,account_tax_profiles.tax_id_ciphertext),tax_id_last4=COALESCE(EXCLUDED.tax_id_last4,account_tax_profiles.tax_id_last4),country=EXCLUDED.country,host_tax_regime=COALESCE(EXCLUDED.host_tax_regime,account_tax_profiles.host_tax_regime),social_security_micro_enterprise=COALESCE($7,account_tax_profiles.social_security_micro_enterprise),social_security_updated_at=CASE WHEN $7 IS NULL THEN account_tax_profiles.social_security_updated_at ELSE now() END,vat_number_ciphertext=COALESCE(EXCLUDED.vat_number_ciphertext,account_tax_profiles.vat_number_ciphertext),vat_number_last4=COALESCE(EXCLUDED.vat_number_last4,account_tax_profiles.vat_number_last4),updated_at=now() RETURNING *`, [req.userId, data.legalName, taxId ? encryptPaymentData(taxId) : null, masked(taxId), data.country, data.hostTaxRegime ?? null, data.socialSecurityMicroEnterprise ?? null, vatNumber ? encryptPaymentData(vatNumber) : null, masked(vatNumber)])
    await syncLeaseValidations(req.userId)
    res.json({ profile: profileFromRow(result.rows[0]) })
  }))
}
