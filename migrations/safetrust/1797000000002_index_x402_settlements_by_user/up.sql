-- Link every x402 settlement to the user it was paid for (3/4): index.
--
-- Per-user spend listing: "what did this user's assistant pay, newest first".
--
-- `CREATE INDEX CONCURRENTLY` is not used: `hasura migrate apply` sends each
-- migration inside one transaction, where Postgres rejects CONCURRENTLY
-- (25001). Building it in its own migration keeps the build (a SHARE lock that
-- blocks writes, not reads) from overlapping the backfill or the schema
-- change. The settlements ledger holds one row per paid request, so the build
-- is short.
CREATE INDEX IF NOT EXISTS idx_x402_settlements_user_id_created_at
  ON safetrust.x402_settlements (user_id, created_at DESC);
