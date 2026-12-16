-- Scheduled messages are sent on behalf of their author, not by the application.
-- Delivery records identify previously sent messages without relying on their text.
UPDATE messages m
SET is_system = false
FROM scheduled_message_deliveries d
WHERE d.message_id = m.id
  AND m.is_system;
