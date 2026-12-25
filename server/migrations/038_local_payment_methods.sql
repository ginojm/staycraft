ALTER TABLE account_payment_methods
  ALTER COLUMN stripe_payment_method_id DROP NOT NULL;

ALTER TABLE account_payment_methods
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS cardholder_name TEXT,
  ADD COLUMN IF NOT EXISTS billing_postal_code TEXT,
  ADD COLUMN IF NOT EXISTS billing_country TEXT NOT NULL DEFAULT 'FR';

DO $$ BEGIN
  ALTER TABLE account_payment_methods ADD CONSTRAINT account_payment_methods_source_check
    CHECK (source IN ('local', 'stripe'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
