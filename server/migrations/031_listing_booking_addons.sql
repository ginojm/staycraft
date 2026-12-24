CREATE TABLE listing_booking_addons (
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  addon_id UUID NOT NULL REFERENCES booking_addons(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (listing_id, addon_id)
);

CREATE INDEX listing_booking_addons_addon_idx ON listing_booking_addons(addon_id, enabled);
