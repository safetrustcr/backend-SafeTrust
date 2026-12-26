-- prune_operational_data() scrubs old webhook payloads by setting them to
-- NULL (event_identity is kept for deduplication). The column was created
-- NOT NULL, so every run that found an old event failed. Allow NULL.
ALTER TABLE safetrust.trustless_work_webhook_events
  ALTER COLUMN payload DROP NOT NULL;
