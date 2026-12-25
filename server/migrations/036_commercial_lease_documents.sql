CREATE TABLE commercial_lease_attachments (
  lease_id UUID NOT NULL REFERENCES commercial_leases(id) ON DELETE CASCADE,
  attachment_id UUID NOT NULL REFERENCES scheduled_attachments(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (lease_id, attachment_id),
  UNIQUE (attachment_id)
);
CREATE INDEX commercial_lease_attachments_lease_idx ON commercial_lease_attachments(lease_id, created_at DESC);
