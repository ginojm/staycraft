CREATE TABLE account_payout_methods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  holder_name TEXT NOT NULL CHECK (length(trim(holder_name)) BETWEEN 2 AND 160),
  iban_ciphertext TEXT NOT NULL,
  bic_ciphertext TEXT NOT NULL,
  iban_last4 TEXT NOT NULL CHECK (iban_last4 ~ '^[A-Z0-9]{4}$'),
  bic_last4 TEXT NOT NULL CHECK (bic_last4 ~ '^[A-Z0-9]{4}$'),
  bank_country CHAR(2) NOT NULL CHECK (bank_country ~ '^[A-Z]{2}$'),
  is_default BOOLEAN NOT NULL DEFAULT false,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'detached')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX account_payout_methods_user_idx ON account_payout_methods(user_id, created_at DESC);
CREATE UNIQUE INDEX account_payout_methods_default_idx ON account_payout_methods(user_id) WHERE is_default AND status = 'active';
