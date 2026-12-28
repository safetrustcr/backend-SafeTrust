-- Reverses 1796700000000_mpp_postgres_store.
--
-- Revoke first so the role holds no privileges on objects that are about to
-- disappear. The admin-provisioned `mpp` role is intentionally preserved.

REVOKE ALL ON TABLE safetrust.mpp_settlements FROM mpp;
REVOKE ALL ON TABLE safetrust.mpp_store FROM mpp;
REVOKE USAGE ON SCHEMA safetrust FROM mpp;

DROP TABLE IF EXISTS safetrust.mpp_settlements;
DROP TABLE IF EXISTS safetrust.mpp_store;
