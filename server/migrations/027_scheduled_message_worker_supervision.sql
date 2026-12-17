CREATE TABLE scheduled_message_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger TEXT NOT NULL CHECK (trigger IN ('startup', 'interval', 'confirmation', 'manual-rerun')),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  eligible_count INTEGER NOT NULL DEFAULT 0 CHECK (eligible_count >= 0),
  sent_count INTEGER NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  reason_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT
);

CREATE TABLE scheduled_message_worker_state (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  last_started_at TIMESTAMPTZ,
  last_completed_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  last_status TEXT CHECK (last_status IN ('running', 'completed', 'failed', 'skipped')),
  last_eligible_count INTEGER NOT NULL DEFAULT 0 CHECK (last_eligible_count >= 0),
  last_sent_count INTEGER NOT NULL DEFAULT 0 CHECK (last_sent_count >= 0),
  last_failed_count INTEGER NOT NULL DEFAULT 0 CHECK (last_failed_count >= 0),
  last_reason_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO scheduled_message_worker_state (id) VALUES (true)
ON CONFLICT (id) DO NOTHING;
