ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';

DO $$ BEGIN
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('user', 'superhost', 'admin'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS users_privileged_idx
  ON users (role, is_active, email_verified_at)
  WHERE role IN ('superhost', 'admin');

-- Replace the legacy participant trigger policy without editing migration 011.
CREATE OR REPLACE FUNCTION ensure_reservation_message_participants() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO conversation_participants (conversation_id, user_id)
  SELECT NEW.id, u.id
  FROM reservations r JOIN listings l ON l.id = r.listing_id
  JOIN users u ON u.id = r.guest_id OR u.id = l.host_id
    OR (u.role IN ('superhost', 'admin') AND u.is_active AND u.email_verified_at IS NOT NULL)
  WHERE r.id = NEW.reservation_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

INSERT INTO conversation_participants (conversation_id, user_id)
SELECT c.id, u.id
FROM conversations c
JOIN reservations r ON r.id = c.reservation_id
JOIN listings l ON l.id = r.listing_id
JOIN users u ON u.id = r.guest_id OR u.id = l.host_id
  OR (u.role IN ('superhost', 'admin') AND u.is_active AND u.email_verified_at IS NOT NULL)
ON CONFLICT DO NOTHING;
