-- No seeded beneficiaries, approvals, accounting rules or money movements.
CREATE TABLE payout_verification_permissions (
  superhost_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  environment TEXT NOT NULL CHECK (environment IN ('development','staging','production')),
  bank_account_id UUID NOT NULL REFERENCES account_payout_methods(id) ON DELETE RESTRICT,
  provider_account_id TEXT NOT NULL CHECK (provider_account_id ~ '^acct_[A-Za-z0-9]+$'),
  provider_bank_id TEXT NOT NULL CHECK (provider_bank_id ~ '^ba_[A-Za-z0-9]+$'),
  funding_account TEXT NOT NULL CHECK (length(trim(funding_account)) > 0),
  accounting_policy_reference TEXT NOT NULL CHECK (length(trim(accounting_policy_reference)) > 0),
  approved_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  enabled BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (superhost_id, environment),
  UNIQUE (provider_account_id, environment)
);
CREATE TABLE payout_verification_tests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  superhost_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  bank_account_id UUID NOT NULL REFERENCES account_payout_methods(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('stripe','simulation')),
  provider_account_id TEXT,
  provider_bank_id TEXT,
  bank_last4 TEXT NOT NULL,
  amount_cents INTEGER NOT NULL DEFAULT 50 CHECK (amount_cents=50),
  currency TEXT NOT NULL DEFAULT 'EUR' CHECK (currency='EUR'),
  statement_descriptor TEXT NOT NULL DEFAULT 'FOYALSTAYS.FR' CHECK (statement_descriptor='FOYALSTAYS.FR'),
  status TEXT NOT NULL DEFAULT 'NOT_TESTED' CHECK (status IN ('NOT_TESTED','PROCESSING','PENDING','SUCCEEDED','FAILED','RECONCILIATION_REQUIRED','REVERSED')),
  environment TEXT NOT NULL CHECK (environment IN ('development','staging','production')),
  provider_transfer_id TEXT UNIQUE,
  provider_payout_id TEXT UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  succeeded_at TIMESTAMPTZ,
  success_locked_at TIMESTAMPTZ,
  failure_code TEXT,
  failure_message TEXT,
  provider_status TEXT,
  funding_account TEXT,
  accounting_policy_reference TEXT,
  fee_cents INTEGER CHECK (fee_cents >= 0),
  reconciliation_status TEXT NOT NULL DEFAULT 'pending' CHECK (reconciliation_status IN ('pending','matched','review_required')),
  notification_id UUID REFERENCES notifications(id) ON DELETE RESTRICT,
  email_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (email_status IN ('not_sent','sending','sent','uncertain')),
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (superhost_id, environment),
  CHECK (status <> 'SUCCEEDED' OR (succeeded_at IS NOT NULL AND success_locked_at IS NOT NULL)),
  CHECK (environment <> 'production' OR provider='stripe')
);
CREATE UNIQUE INDEX payout_verification_one_success ON payout_verification_tests(superhost_id) WHERE environment='production' AND success_locked_at IS NOT NULL;
CREATE TABLE payout_verification_audit (
  id BIGSERIAL PRIMARY KEY,
  test_id UUID REFERENCES payout_verification_tests(id) ON DELETE RESTRICT,
  actor_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE payout_verification_events (
  event_id TEXT PRIMARY KEY,
  test_id UUID NOT NULL REFERENCES payout_verification_tests(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE FUNCTION preserve_payout_verification_success() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Payout verification history is permanent'; END IF;
  IF OLD.success_locked_at IS NOT NULL AND (NEW.success_locked_at IS DISTINCT FROM OLD.success_locked_at OR NEW.superhost_id IS DISTINCT FROM OLD.superhost_id OR NEW.environment IS DISTINCT FROM OLD.environment OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.attempt IS DISTINCT FROM OLD.attempt) THEN
    RAISE EXCEPTION 'Payout verification success lock is permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_verification_permanent_lock BEFORE UPDATE OR DELETE ON payout_verification_tests FOR EACH ROW EXECUTE FUNCTION preserve_payout_verification_success();
