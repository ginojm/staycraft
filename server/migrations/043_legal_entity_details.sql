ALTER TABLE billing_legal_entity_versions
  ADD COLUMN legal_details JSONB NOT NULL DEFAULT '{}'::jsonb;
