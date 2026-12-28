DROP INDEX IF EXISTS safetrust.idx_messages_agent_event_dedupe;

ALTER TABLE safetrust.messages
  DROP COLUMN IF EXISTS dedupe_key;
