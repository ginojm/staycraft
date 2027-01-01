-- New requests: 1 EUR. Historical 50-cent requests remain unchanged and reconcilable.
ALTER TABLE payout_verification_permissions ADD COLUMN provider_bank_name TEXT;
ALTER TABLE payout_verification_tests DROP CONSTRAINT payout_verification_tests_amount_cents_check;
ALTER TABLE payout_verification_tests ALTER COLUMN amount_cents SET DEFAULT 100;
ALTER TABLE payout_verification_tests ADD CONSTRAINT payout_verification_amount_history CHECK (amount_cents IN (50,100));
ALTER TABLE payout_verification_tests DROP CONSTRAINT payout_verification_tests_superhost_id_environment_key;
CREATE UNIQUE INDEX payout_verification_user_active ON payout_verification_tests(superhost_id,environment)
WHERE NOT (status='FAILED' AND COALESCE(failure_code,'')='PRECHECK_FAILED' AND provider_transfer_id IS NULL AND provider_payout_id IS NULL AND success_locked_at IS NULL);
ALTER TABLE payout_verification_tests
  ADD COLUMN receipt_confirmed_at TIMESTAMPTZ,
  ADD COLUMN receipt_confirmed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN receipt_received_on DATE,
  ADD COLUMN receipt_reference TEXT;
ALTER TABLE payout_verification_tests ADD COLUMN authorized_fee_cents INTEGER CHECK (authorized_fee_cents>=0);

CREATE TABLE payout_verification_company_rights (
  company_key TEXT NOT NULL CHECK (company_key='GINOT_IMMO_SAS'),
  environment TEXT NOT NULL CHECK (environment='production'),
  active_test_id UUID NOT NULL REFERENCES payout_verification_tests(id) DEFERRABLE INITIALLY DEFERRED,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(company_key,environment)
);
-- Preserve every old success; do not fabricate confirmation of bank receipt.
INSERT INTO payout_verification_company_rights(company_key,environment,active_test_id,consumed_at)
SELECT 'GINOT_IMMO_SAS',environment,
  (array_agg(id ORDER BY (success_locked_at IS NOT NULL) DESC,requested_at,id))[1],
  min(success_locked_at)
FROM payout_verification_tests WHERE environment='production' GROUP BY environment;

CREATE FUNCTION guard_company_payout_verification() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE existing UUID;
BEGIN
  IF TG_OP='UPDATE' AND NEW.amount_cents IS DISTINCT FROM OLD.amount_cents THEN
    RAISE EXCEPTION 'Previously authorized verification amount is immutable';
  END IF;
  IF TG_OP='UPDATE' AND OLD.success_locked_at IS NOT NULL AND NEW.authorized_fee_cents IS DISTINCT FROM OLD.authorized_fee_cents THEN
    RAISE EXCEPTION 'The authorized fee ceiling of a paid verification is immutable';
  END IF;
  IF TG_OP='INSERT' AND NEW.amount_cents<>100 THEN RAISE EXCEPTION 'New verification amount must be 100 cents'; END IF;
  IF TG_OP='INSERT' AND NEW.environment='production' THEN
    PERFORM pg_advisory_xact_lock(hashtext('payout-verification-budget'));
    INSERT INTO payout_verification_company_rights(company_key,environment,active_test_id)
      VALUES ('GINOT_IMMO_SAS','production',NEW.id) ON CONFLICT DO NOTHING;
    SELECT active_test_id INTO existing FROM payout_verification_company_rights
      WHERE company_key='GINOT_IMMO_SAS' AND environment='production' FOR UPDATE;
    IF existing<>NEW.id THEN RAISE EXCEPTION 'Company verification already reserved' USING ERRCODE='23505'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_verification_company_guard BEFORE INSERT OR UPDATE ON payout_verification_tests FOR EACH ROW EXECUTE FUNCTION guard_company_payout_verification();

CREATE FUNCTION preserve_company_verification_right() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior payout_verification_tests;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Company verification right is permanent'; END IF;
  IF OLD.consumed_at IS NOT NULL AND (OLD.consumed_at IS DISTINCT FROM NEW.consumed_at OR OLD.active_test_id IS DISTINCT FROM NEW.active_test_id) THEN
    RAISE EXCEPTION 'Company verification right cannot be reset';
  END IF;
  IF OLD.active_test_id IS DISTINCT FROM NEW.active_test_id THEN
    SELECT * INTO prior FROM payout_verification_tests WHERE id=OLD.active_test_id;
    IF prior.status<>'FAILED' OR COALESCE(prior.failure_code,'')<>'PRECHECK_FAILED' OR prior.provider_transfer_id IS NOT NULL OR prior.provider_payout_id IS NOT NULL OR prior.success_locked_at IS NOT NULL OR NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only a confirmed precheck with no financial call can be replaced';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_verification_company_permanent BEFORE UPDATE OR DELETE ON payout_verification_company_rights FOR EACH ROW EXECUTE FUNCTION preserve_company_verification_right();
CREATE FUNCTION record_company_verification_success() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.environment='production' AND NEW.success_locked_at IS NOT NULL THEN
    UPDATE payout_verification_company_rights SET consumed_at=COALESCE(consumed_at,NEW.success_locked_at)
      WHERE company_key='GINOT_IMMO_SAS' AND environment='production';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_verification_company_success AFTER UPDATE ON payout_verification_tests FOR EACH ROW EXECUTE FUNCTION record_company_verification_success();
