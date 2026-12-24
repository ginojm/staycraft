ALTER TABLE listing_services
  ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'other',
  ADD COLUMN IF NOT EXISTS short_description TEXT,
  ADD COLUMN IF NOT EXISTS long_description TEXT,
  ADD COLUMN IF NOT EXISTS photo_url TEXT,
  ADD COLUMN IF NOT EXISTS min_quantity INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS max_quantity INTEGER NOT NULL DEFAULT 12,
  ADD COLUMN IF NOT EXISTS availability_mode TEXT NOT NULL DEFAULT 'always',
  ADD COLUMN IF NOT EXISTS available_weekdays SMALLINT[] NOT NULL DEFAULT ARRAY[0,1,2,3,4,5,6]::smallint[],
  ADD COLUMN IF NOT EXISTS available_from TIME,
  ADD COLUMN IF NOT EXISTS available_to TIME,
  ADD COLUMN IF NOT EXISTS minimum_notice_minutes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fulfillment_mode TEXT NOT NULL DEFAULT 'auto',
  ADD COLUMN IF NOT EXISTS sales_channels TEXT[] NOT NULL DEFAULT ARRAY['booking']::text[],
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE listing_services DROP CONSTRAINT IF EXISTS listing_services_billing_unit_check;
ALTER TABLE listing_services ADD CONSTRAINT listing_services_billing_unit_check
  CHECK (billing_unit IN ('stay','night','guest','guest_night','adult','child','unit','intervention','trip','hour'));

DO $$ BEGIN
  ALTER TABLE listing_services ADD CONSTRAINT listing_services_category_check
    CHECK (category IN ('arrival_departure','food','comfort','transport','experience','other'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE listing_services ADD CONSTRAINT listing_services_quantity_check
    CHECK (min_quantity > 0 AND max_quantity >= min_quantity);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE listing_services ADD CONSTRAINT listing_services_availability_check
    CHECK (availability_mode IN ('always','scheduled','on_request'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE listing_services ADD CONSTRAINT listing_services_fulfillment_check
    CHECK (fulfillment_mode IN ('auto','host_approval','on_request'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE listing_service_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE RESTRICT,
  reservation_id UUID REFERENCES reservations(id) ON DELETE RESTRICT,
  service_id UUID REFERENCES listing_services(id) ON DELETE RESTRICT,
  guest_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  scheduled_for DATE,
  time_slot TEXT,
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'EUR',
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending','paid','failed','partially_refunded','refunded')),
  operational_status TEXT NOT NULL DEFAULT 'pending_approval' CHECK (operational_status IN ('pending_approval','confirmed','to_prepare','in_progress','completed','cancelled')),
  stripe_payment_intent_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX listing_service_orders_host_schedule ON listing_service_orders(listing_id, scheduled_for, operational_status);
CREATE INDEX listing_service_orders_reservation ON listing_service_orders(reservation_id, created_at DESC);
CREATE INDEX listing_service_orders_guest ON listing_service_orders(guest_id, created_at DESC);
