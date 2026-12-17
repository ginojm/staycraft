ALTER TABLE listings ADD COLUMN IF NOT EXISTS slug TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS listings_slug_unique ON listings (slug) WHERE slug IS NOT NULL;

CREATE TABLE host_listing_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_listing_id UUID REFERENCES listings(id) ON DELETE SET NULL,
  step SMALLINT NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 10),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX host_listing_drafts_owner_idx ON host_listing_drafts (owner_id, updated_at DESC);
CREATE TRIGGER host_listing_drafts_set_updated_at BEFORE UPDATE ON host_listing_drafts
FOR EACH ROW EXECUTE FUNCTION set_updated_at();
