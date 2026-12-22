CREATE TABLE pricing_platform_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  enabled BOOLEAN NOT NULL DEFAULT false,
  commission_model TEXT NOT NULL DEFAULT 'traveler_only' CHECK (commission_model IN ('traveler_only', 'shared', 'host_only')),
  traveler_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (traveler_rate_bps BETWEEN 0 AND 10000),
  host_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (host_rate_bps BETWEEN 0 AND 10000),
  traveler_min_cents INTEGER CHECK (traveler_min_cents IS NULL OR traveler_min_cents >= 0),
  traveler_max_cents INTEGER CHECK (traveler_max_cents IS NULL OR traveler_max_cents >= 0),
  vat_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (vat_rate_bps BETWEEN 0 AND 10000),
  commission_bases JSONB NOT NULL DEFAULT '{"lodging":true,"addons":true,"cleaning":false,"linen":false,"touristTax":false,"deposit":false}'::jsonb,
  legacy_service_fee_bps INTEGER NOT NULL DEFAULT 1200 CHECK (legacy_service_fee_bps BETWEEN 0 AND 10000),
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE pricing_configuration_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type TEXT NOT NULL CHECK (entity_type IN ('platform_settings', 'commission_policy', 'listing_rule', 'tax_rule', 'tax_profile', 'listing_service')),
  entity_id UUID,
  changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  before_state JSONB,
  after_state JSONB NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX pricing_configuration_history_lookup ON pricing_configuration_history(entity_type, entity_id, changed_at DESC);

CREATE TABLE pricing_commission_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope TEXT NOT NULL CHECK (scope IN ('platform', 'host', 'listing')),
  scope_id UUID,
  commission_model TEXT NOT NULL CHECK (commission_model IN ('traveler_only', 'shared', 'host_only')),
  traveler_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (traveler_rate_bps BETWEEN 0 AND 10000),
  host_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (host_rate_bps BETWEEN 0 AND 10000),
  traveler_min_cents INTEGER CHECK (traveler_min_cents IS NULL OR traveler_min_cents >= 0),
  traveler_max_cents INTEGER CHECK (traveler_max_cents IS NULL OR traveler_max_cents >= 0),
  vat_rate_bps INTEGER NOT NULL DEFAULT 0 CHECK (vat_rate_bps BETWEEN 0 AND 10000),
  commission_bases JSONB NOT NULL DEFAULT '{"lodging":true,"addons":true,"cleaning":false,"linen":false,"touristTax":false,"deposit":false}'::jsonb,
  valid_from DATE NOT NULL DEFAULT CURRENT_DATE,
  valid_to DATE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((scope = 'platform' AND scope_id IS NULL) OR (scope <> 'platform' AND scope_id IS NOT NULL))
);
CREATE INDEX pricing_commission_policy_lookup ON pricing_commission_policies(scope, scope_id, enabled, valid_from, valid_to);

CREATE TABLE listing_pricing_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('date', 'season', 'weekday', 'weekend', 'weekly_discount', 'monthly_discount', 'last_minute', 'early_bird')),
  starts_on DATE,
  ends_on DATE,
  day_of_week SMALLINT CHECK (day_of_week IS NULL OR day_of_week BETWEEN 0 AND 6),
  amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0),
  percent_bps INTEGER CHECK (percent_bps IS NULL OR percent_bps BETWEEN -10000 AND 10000),
  minimum_nights INTEGER CHECK (minimum_nights IS NULL OR minimum_nights > 0),
  priority INTEGER NOT NULL DEFAULT 0,
  enabled BOOLEAN NOT NULL DEFAULT true,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on >= starts_on),
  CHECK (amount_cents IS NOT NULL OR percent_bps IS NOT NULL OR rule_type IN ('last_minute', 'early_bird'))
);
CREATE INDEX listing_pricing_rules_lookup ON listing_pricing_rules(listing_id, enabled, starts_on, ends_on, priority DESC);

CREATE TABLE listing_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  billing_unit TEXT NOT NULL DEFAULT 'stay' CHECK (billing_unit IN ('stay', 'night', 'guest', 'guest_night')),
  mandatory BOOLEAN NOT NULL DEFAULT false,
  commissionable BOOLEAN NOT NULL DEFAULT true,
  active BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, code)
);

CREATE TABLE tourist_tax_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code CHAR(2) NOT NULL DEFAULT 'FR',
  region TEXT,
  department TEXT,
  commune TEXT,
  code_insee TEXT,
  beneficiary TEXT NOT NULL DEFAULT 'commune',
  accommodation_category TEXT,
  stars SMALLINT CHECK (stars IS NULL OR stars BETWEEN 0 AND 5),
  unclassified BOOLEAN,
  amount_cents_per_person_night INTEGER CHECK (amount_cents_per_person_night IS NULL OR amount_cents_per_person_night >= 0),
  percent_bps INTEGER CHECK (percent_bps IS NULL OR percent_bps BETWEEN 0 AND 10000),
  cap_cents_per_person_night INTEGER CHECK (cap_cents_per_person_night IS NULL OR cap_cents_per_person_night >= 0),
  exemptions JSONB NOT NULL DEFAULT '{}'::jsonb,
  additional_taxes JSONB NOT NULL DEFAULT '[]'::jsonb,
  valid_from DATE NOT NULL,
  valid_to DATE,
  source_url TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'validated', 'retired')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (amount_cents_per_person_night IS NOT NULL OR percent_bps IS NOT NULL)
);
CREATE INDEX tourist_tax_rules_lookup ON tourist_tax_rules(country_code, department, commune, valid_from, valid_to, status);

CREATE TABLE listing_tax_profiles (
  listing_id UUID PRIMARY KEY REFERENCES listings(id) ON DELETE CASCADE,
  country_code CHAR(2) NOT NULL DEFAULT 'FR',
  region TEXT,
  department TEXT,
  commune TEXT,
  code_insee TEXT,
  accommodation_category TEXT,
  stars SMALLINT CHECK (stars IS NULL OR stars BETWEEN 0 AND 5),
  tax_rule_id UUID REFERENCES tourist_tax_rules(id) ON DELETE RESTRICT,
  enabled BOOLEAN NOT NULL DEFAULT false,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE reservation_pricing_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id UUID NOT NULL UNIQUE REFERENCES reservations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 1,
  currency CHAR(3) NOT NULL DEFAULT 'EUR',
  input JSONB NOT NULL,
  nightly_breakdown JSONB NOT NULL DEFAULT '[]'::jsonb,
  gross_lodging_cents INTEGER NOT NULL CHECK (gross_lodging_cents >= 0),
  discounts_cents INTEGER NOT NULL DEFAULT 0 CHECK (discounts_cents >= 0),
  addons_cents INTEGER NOT NULL DEFAULT 0 CHECK (addons_cents >= 0),
  cleaning_cents INTEGER NOT NULL DEFAULT 0 CHECK (cleaning_cents >= 0),
  linen_cents INTEGER NOT NULL DEFAULT 0 CHECK (linen_cents >= 0),
  service_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (service_fee_cents >= 0),
  tourist_tax_cents INTEGER NOT NULL DEFAULT 0 CHECK (tourist_tax_cents >= 0),
  host_commission_cents INTEGER NOT NULL DEFAULT 0 CHECK (host_commission_cents >= 0),
  traveler_total_cents INTEGER NOT NULL CHECK (traveler_total_cents >= 0),
  host_net_cents INTEGER NOT NULL CHECK (host_net_cents >= 0),
  tax_rule_id UUID REFERENCES tourist_tax_rules(id) ON DELETE RESTRICT,
  calculated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE financial_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id UUID REFERENCES reservations(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('traveler_charge', 'traveler_commission', 'host_commission', 'tourist_tax', 'stripe_fee', 'refund', 'adjustment')),
  amount_cents INTEGER NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'EUR',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'posted', 'voided')),
  idempotency_key TEXT NOT NULL UNIQUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX financial_transactions_reservation ON financial_transactions(reservation_id, occurred_at);

INSERT INTO pricing_platform_settings (id)
VALUES (true)
ON CONFLICT (id) DO NOTHING;
