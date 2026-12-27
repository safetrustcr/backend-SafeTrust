-- The backfill cannot be undone selectively: clearing user_id/tenant_id would
-- also erase attributions written by the application since. Rolling back
-- 1797000000000 drops tenant_id, which is what restores the old table.
SELECT 1;
