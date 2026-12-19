-- Restore the original automated message event type check.
ALTER TABLE hotel_industry.messages
  DROP CONSTRAINT IF EXISTS hotel_event_type_requires_automated;

ALTER TABLE hotel_industry.messages
  ADD CONSTRAINT hotel_event_type_requires_automated
  CHECK (event_type IS NULL OR is_automated = true);
