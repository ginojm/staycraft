import { pool } from './db.js'

// Completeness checks only: never enable payouts or override an explicit rejection.
export async function syncLeaseValidations(ownerId = null) {
  await pool.query(`WITH readiness AS (
    SELECT l.id,
      (length(trim(COALESCE(t.legal_name,''))) >= 2
        AND length(trim(COALESCE(t.tax_id_ciphertext,''))) > 0
        AND t.country ~ '^[A-Z]{2}$') AS legal_ready,
      ((length(trim(COALESCE(t.host_tax_regime,''))) > 0
        OR (t.social_security_micro_enterprise=true AND t.social_security_updated_at IS NOT NULL))
        AND length(trim(l.contract_reference)) > 0
        AND l.starts_on IS NOT NULL AND l.variable_rent_bps BETWEEN 0 AND 10000
        AND l.rent_base IN ('lodging_excluding_vat','lodging_including_vat','operating_revenue_excluding_vat','operating_revenue_including_vat')) AS accounting_ready,
      EXISTS (SELECT 1 FROM account_payout_methods b WHERE b.user_id=l.owner_id
        AND b.status='active' AND length(trim(b.holder_name)) >= 2
        AND length(trim(b.iban_ciphertext)) > 0 AND length(trim(b.bic_ciphertext)) > 0) AS banking_ready
    FROM commercial_leases l LEFT JOIN account_tax_profiles t ON t.user_id=l.owner_id
    WHERE ($1::uuid IS NULL OR l.owner_id=$1)
  ), desired AS (
    SELECT l.id,
      CASE WHEN l.legal_validation_status='rejected' THEN 'rejected' WHEN COALESCE(r.legal_ready,false) THEN 'validated' ELSE 'pending' END AS legal,
      CASE WHEN l.accounting_validation_status='rejected' THEN 'rejected' WHEN COALESCE(r.accounting_ready,false) THEN 'validated' ELSE 'pending' END AS accounting,
      CASE WHEN l.banking_validation_status='rejected' THEN 'rejected' WHEN r.banking_ready THEN 'validated' ELSE 'pending' END AS banking
    FROM commercial_leases l JOIN readiness r ON r.id=l.id
  ) UPDATE commercial_leases l SET legal_validation_status=d.legal,
    accounting_validation_status=d.accounting, banking_validation_status=d.banking,
    owner_payouts_enabled=l.owner_payouts_enabled AND d.legal='validated' AND d.accounting='validated' AND d.banking='validated',
    updated_at=now()
    FROM desired d WHERE l.id=d.id AND
      (l.legal_validation_status IS DISTINCT FROM d.legal OR l.accounting_validation_status IS DISTINCT FROM d.accounting
       OR l.banking_validation_status IS DISTINCT FROM d.banking
       OR (l.owner_payouts_enabled AND (d.legal<>'validated' OR d.accounting<>'validated' OR d.banking<>'validated')))`, [ownerId])
}
