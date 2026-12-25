CREATE TABLE account_tax_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  legal_name TEXT NOT NULL CHECK (length(trim(legal_name)) BETWEEN 2 AND 160),
  tax_id_ciphertext TEXT,
  tax_id_last4 TEXT,
  country CHAR(2) NOT NULL DEFAULT 'FR' CHECK (country ~ '^[A-Z]{2}$'),
  host_tax_regime TEXT,
  social_security_micro_enterprise BOOLEAN NOT NULL DEFAULT false,
  social_security_updated_at TIMESTAMPTZ,
  vat_number_ciphertext TEXT,
  vat_number_last4 TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
