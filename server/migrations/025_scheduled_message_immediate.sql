ALTER TABLE scheduled_messages
  ALTER COLUMN send_time DROP NOT NULL,
  ALTER COLUMN send_time DROP DEFAULT;
