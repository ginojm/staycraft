ALTER TABLE listings ADD COLUMN calendar_timezone TEXT NOT NULL DEFAULT 'Europe/Paris';
UPDATE listings SET calendar_timezone = 'America/Martinique'
WHERE lower(country) = 'martinique' OR lower(region) = 'martinique';

CREATE TABLE calendar_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('airbnb', 'booking', 'vrbo', 'custom')),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  encrypted_url TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'syncing', 'healthy', 'error', 'stale', 'disabled')),
  etag TEXT,
  last_modified TEXT,
  last_attempt_at TIMESTAMPTZ,
  last_success_at TIMESTAMPTZ,
  next_sync_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX calendar_connections_due_idx ON calendar_connections (next_sync_at) WHERE enabled;
CREATE INDEX calendar_connections_listing_idx ON calendar_connections (listing_id);

CREATE TABLE calendar_external_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id UUID NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  uid TEXT NOT NULL CHECK (length(uid) BETWEEN 1 AND 512),
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (connection_id, uid),
  CHECK (check_out > check_in)
);
CREATE INDEX calendar_events_dates_idx ON calendar_external_events USING gist (daterange(check_in, check_out, '[)')) WHERE active;

CREATE TABLE calendar_manual_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  check_in DATE NOT NULL,
  check_out DATE NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('manual', 'maintenance')),
  note TEXT NOT NULL DEFAULT '',
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (check_out > check_in)
);
CREATE INDEX calendar_blocks_listing_dates_idx ON calendar_manual_blocks (listing_id, check_in, check_out);

CREATE TABLE calendar_export_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
CREATE INDEX calendar_export_tokens_listing_idx ON calendar_export_tokens (listing_id) WHERE revoked_at IS NULL;

CREATE TABLE calendar_sync_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  connection_id UUID NOT NULL REFERENCES calendar_connections(id) ON DELETE CASCADE,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'unchanged', 'error')),
  event_count INTEGER,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX calendar_sync_logs_connection_idx ON calendar_sync_logs (connection_id, created_at DESC);

CREATE TABLE calendar_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL CHECK (source_type IN ('external', 'manual')),
  source_id UUID NOT NULL,
  other_type TEXT NOT NULL CHECK (other_type IN ('reservation', 'external', 'manual')),
  other_id UUID NOT NULL,
  classification TEXT NOT NULL DEFAULT 'possible_mirror' CHECK (classification IN ('possible_mirror', 'direct_overlap')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution_note TEXT,
  resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source_type, source_id, other_type, other_id)
);
CREATE INDEX calendar_conflicts_listing_status_idx ON calendar_conflicts (listing_id, status);

CREATE TABLE calendar_conflict_actions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conflict_id UUID NOT NULL REFERENCES calendar_conflicts(id) ON DELETE CASCADE,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'resolved', 'dismissed')),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX calendar_conflict_actions_conflict_idx ON calendar_conflict_actions (conflict_id, created_at DESC);

-- A paid Checkout that cannot be matched because a calendar changed is not a reservation.
-- Keep a durable, idempotent refund/reconciliation record independent of reservations.
CREATE TABLE calendar_payment_reconciliations (
  session_id TEXT PRIMARY KEY,
  payment_intent_id TEXT NOT NULL,
  draft_id UUID,
  reservation_id UUID,
  amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
  currency CHAR(3) NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'refunded', 'error')),
  refund_id TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
