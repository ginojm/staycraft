CREATE TABLE billing_legal_entity_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  version_no INTEGER NOT NULL UNIQUE,
  legal_name TEXT NOT NULL CHECK (length(trim(legal_name)) BETWEEN 2 AND 160),
  trading_name TEXT NOT NULL DEFAULT 'FoyalStays' CHECK (length(trim(trading_name)) BETWEEN 1 AND 120),
  legal_form TEXT NOT NULL DEFAULT 'SAS',
  registration_number TEXT NOT NULL,
  vat_number TEXT,
  address_line TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  city TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'France',
  vat_regime TEXT NOT NULL DEFAULT 'normal' CHECK (vat_regime IN ('normal', 'franchise', 'exempt')),
  vat_default_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (vat_default_rate_bps BETWEEN 0 AND 10000),
  invoice_prefix TEXT NOT NULL DEFAULT 'GIN' CHECK (invoice_prefix ~ '^[A-Z0-9]{2,8}$'),
  valid_from DATE NOT NULL,
  valid_to DATE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX billing_legal_entity_validity_idx ON billing_legal_entity_versions(valid_from, valid_to);

CREATE TABLE billing_invoice_sequences (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  next_value BIGINT NOT NULL DEFAULT 1 CHECK (next_value > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO billing_invoice_sequences (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE TABLE commercial_leases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL UNIQUE REFERENCES listings(id) ON DELETE RESTRICT,
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  contract_reference TEXT NOT NULL CHECK (length(trim(contract_reference)) BETWEEN 1 AND 160),
  signed_on DATE,
  starts_on DATE NOT NULL,
  ends_on DATE,
  variable_rent_bps INTEGER NOT NULL CHECK (variable_rent_bps BETWEEN 0 AND 10000),
  rent_base TEXT NOT NULL CHECK (rent_base IN ('lodging_excluding_vat', 'lodging_including_vat', 'operating_revenue_excluding_vat', 'operating_revenue_including_vat')),
  legal_validation_status TEXT NOT NULL DEFAULT 'pending' CHECK (legal_validation_status IN ('pending', 'validated', 'rejected')),
  accounting_validation_status TEXT NOT NULL DEFAULT 'pending' CHECK (accounting_validation_status IN ('pending', 'validated', 'rejected')),
  banking_validation_status TEXT NOT NULL DEFAULT 'pending' CHECK (banking_validation_status IN ('pending', 'validated', 'rejected')),
  owner_payouts_enabled BOOLEAN NOT NULL DEFAULT false,
  notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_on IS NULL OR ends_on >= starts_on),
  CHECK (NOT owner_payouts_enabled OR (legal_validation_status = 'validated' AND accounting_validation_status = 'validated' AND banking_validation_status = 'validated'))
);
CREATE INDEX commercial_leases_owner_idx ON commercial_leases(owner_id, starts_on, ends_on);

CREATE TABLE billing_invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_number TEXT NOT NULL UNIQUE,
  invoice_type TEXT NOT NULL CHECK (invoice_type IN ('deposit', 'final', 'credit')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'void')),
  reservation_id UUID REFERENCES reservations(id) ON DELETE SET NULL,
  original_invoice_id UUID REFERENCES billing_invoices(id) ON DELETE RESTRICT,
  issuer_snapshot JSONB NOT NULL,
  customer_snapshot JSONB NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'EUR',
  subtotal_excl_vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_excl_vat_cents >= 0),
  vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (vat_cents >= 0),
  tourist_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tourist_tax_cents >= 0),
  total_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  issued_at TIMESTAMPTZ,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'issued') = (issued_at IS NOT NULL))
);
CREATE INDEX billing_invoices_reservation_idx ON billing_invoices(reservation_id, created_at DESC);
CREATE INDEX billing_invoices_status_idx ON billing_invoices(status, created_at DESC);

CREATE TABLE billing_invoice_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID NOT NULL REFERENCES billing_invoices(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('lodging', 'annex', 'vat', 'tourist_tax')),
  description TEXT NOT NULL,
  quantity NUMERIC(12, 3) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_amount_excl_vat_cents INTEGER NOT NULL CHECK (unit_amount_excl_vat_cents >= 0),
  subtotal_excl_vat_cents INTEGER NOT NULL CHECK (subtotal_excl_vat_cents >= 0),
  vat_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (vat_rate_bps BETWEEN 0 AND 10000),
  vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (vat_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX billing_invoice_lines_invoice_idx ON billing_invoice_lines(invoice_id, category);

CREATE TABLE owner_revenue_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'validated', 'paid')),
  lodging_revenue_excl_vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (lodging_revenue_excl_vat_cents >= 0),
  annex_revenue_excl_vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (annex_revenue_excl_vat_cents >= 0),
  vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (vat_cents >= 0),
  tourist_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tourist_tax_cents >= 0),
  operating_revenue_excl_vat_cents INTEGER NOT NULL DEFAULT 0 CHECK (operating_revenue_excl_vat_cents >= 0),
  variable_rent_cents INTEGER NOT NULL DEFAULT 0 CHECK (variable_rent_cents >= 0),
  lease_id UUID REFERENCES commercial_leases(id) ON DELETE RESTRICT,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, period_start, period_end),
  CHECK (period_end >= period_start)
);
CREATE INDEX owner_revenue_statements_period_idx ON owner_revenue_statements(period_start, period_end, status);
