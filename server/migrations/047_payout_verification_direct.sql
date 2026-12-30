ALTER TABLE payout_verification_permissions
  ADD COLUMN payout_mode TEXT NOT NULL DEFAULT 'STRIPE_CONNECT' CHECK (payout_mode IN ('STRIPE_DIRECT','STRIPE_CONNECT')),
  ADD COLUMN bank_fingerprint TEXT,
  ADD COLUMN bank_review_reference TEXT,
  ADD COLUMN provider_verified_at TIMESTAMPTZ,
  ADD CONSTRAINT direct_permission_evidence CHECK (payout_mode <> 'STRIPE_DIRECT' OR
    (bank_fingerprint IS NOT NULL AND bank_review_reference IS NOT NULL AND length(trim(bank_fingerprint))>0 AND length(trim(bank_review_reference))>0 AND provider_verified_at IS NOT NULL));
ALTER TABLE payout_verification_tests
  ADD COLUMN payout_mode TEXT NOT NULL DEFAULT 'STRIPE_CONNECT' CHECK (payout_mode IN ('STRIPE_DIRECT','STRIPE_CONNECT')),
  ADD COLUMN bank_fingerprint TEXT,
  ADD COLUMN bank_review_reference TEXT,
  ADD CONSTRAINT direct_payout_has_no_transfer CHECK (payout_mode <> 'STRIPE_DIRECT' OR provider_transfer_id IS NULL);
-- Preserve every existing lock. No beneficiaries, bank links or operations seeded.
CREATE OR REPLACE FUNCTION preserve_payout_verification_success() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Payout verification history is permanent'; END IF;
  IF OLD.success_locked_at IS NOT NULL AND
    (NEW.success_locked_at IS DISTINCT FROM OLD.success_locked_at OR NEW.superhost_id IS DISTINCT FROM OLD.superhost_id
     OR NEW.environment IS DISTINCT FROM OLD.environment OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.attempt IS DISTINCT FROM OLD.attempt OR NEW.payout_mode IS DISTINCT FROM OLD.payout_mode
     OR NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id OR NEW.provider_bank_id IS DISTINCT FROM OLD.provider_bank_id
     OR NEW.bank_fingerprint IS DISTINCT FROM OLD.bank_fingerprint) THEN
    RAISE EXCEPTION 'Payout verification success lock is permanent';
  END IF;
  RETURN NEW;
END $$;
