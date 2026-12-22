-- Restore NOT NULL. Rows already scrubbed get an empty object so the
-- constraint can be re-applied.
UPDATE safetrust.trustless_work_webhook_events
   SET payload = '{}'::jsonb
 WHERE payload IS NULL;

ALTER TABLE safetrust.trustless_work_webhook_events
  ALTER COLUMN payload SET NOT NULL;
