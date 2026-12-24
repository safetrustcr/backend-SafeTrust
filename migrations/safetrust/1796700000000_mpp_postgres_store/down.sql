-- Reverses 1796700000000_mpp_postgres_store.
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
DECLARE
  owned_by_migration boolean;
BEGIN
  -- Only remove the role when this migration created it. An `mpp` role that
  -- predates the migration (provisioned externally) is left in place, and its
  -- settings are not reset, so the rollback does not destroy state it did not
  -- create. The up migration writes this comment when it creates the role.
  SELECT shobj_description(oid, 'pg_authid') = 'created by migration 1796700000000_mpp_postgres_store'
    INTO owned_by_migration
    FROM pg_roles
   WHERE rolname = 'mpp';

  IF owned_by_migration THEN
    EXECUTE 'DROP ROLE mpp'; -- security-reviewed: role created by this migration, now unused
  END IF;
END
$$;
