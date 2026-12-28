ALTER TABLE tourist_tax_rules ADD COLUMN open_ended_reason TEXT;
-- Historical periods remain unchanged. New open-ended periods require an
-- explicit source and justification through the administration API.
