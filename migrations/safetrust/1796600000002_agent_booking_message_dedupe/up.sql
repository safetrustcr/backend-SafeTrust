-- Reservation-scoped deduplication for automated agent messages. Retries and
-- recovery paths pass the reservation id as dedupe_key, so the same booking
-- message is never inserted twice into a conversation.
ALTER TABLE safetrust.messages
  ADD COLUMN IF NOT EXISTS dedupe_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_agent_event_dedupe
  ON safetrust.messages (conversation_id, event_type, dedupe_key)
  WHERE is_automated = true AND dedupe_key IS NOT NULL;
