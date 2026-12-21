-- The backfill cannot be undone selectively: clearing user_id/tenant_id would
-- also erase attributions written by the application since. Rolling back
-- 1796600000000 drops both columns, which is what restores the old table.
SELECT 1;
