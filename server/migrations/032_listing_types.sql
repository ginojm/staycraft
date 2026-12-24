CREATE TABLE listing_types (
  name TEXT PRIMARY KEY CHECK (char_length(btrim(name)) BETWEEN 1 AND 80 AND name = btrim(name)),
  active BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX listing_types_name_lower_idx ON listing_types (lower(name));
