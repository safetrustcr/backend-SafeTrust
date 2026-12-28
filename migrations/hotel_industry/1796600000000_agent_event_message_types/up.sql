-- Intentionally a no-op. The hotel_industry check is already permissive
-- (`event_type IS NULL OR is_automated = true`), so it already allows the agent
-- event types. Rebuilding it would scan the table under an ACCESS EXCLUSIVE
-- lock without changing the constraint.
SELECT 1;
