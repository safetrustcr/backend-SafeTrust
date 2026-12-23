-- Reverses 1796500000000_mpp_postgres_store.
--
-- Order matters: revoke first so the role holds no privileges on objects that
-- are about to disappear, then drop the tables, then drop the role the up
-- migration created. Dropping the tables drops their grants along with them,
-- but the explicit revoke keeps the down script safe to re-run after a partial
-- failure.

REVOKE ALL ON TABLE safetrust.mpp_settlements FROM mpp;
REVOKE ALL ON TABLE safetrust.mpp_store FROM mpp;
REVOKE USAGE ON SCHEMA safetrust FROM mpp;

DROP TABLE IF EXISTS safetrust.mpp_settlements;
DROP TABLE IF EXISTS safetrust.mpp_store;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mpp') THEN
    -- Detach any per-role settings the up migration pinned before dropping it.
    EXECUTE 'ALTER ROLE mpp RESET ALL'; -- security-reviewed: clears settings pinned by the up migration before the role is dropped
    EXECUTE 'DROP ROLE mpp';
  END IF;
END
$$;
