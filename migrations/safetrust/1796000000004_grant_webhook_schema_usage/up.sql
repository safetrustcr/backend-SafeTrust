-- The webhook role needs schema USAGE in addition to table DML privileges.
-- Schema grants are database-local, so the role bootstrap in the default
-- database does not grant access in the safetrust tenant database.
DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook') THEN
        EXECUTE 'GRANT USAGE ON SCHEMA safetrust TO webhook'; -- security-reviewed: permit resolving SafeTrust tables without CREATE
    ELSE
        RAISE NOTICE 'role webhook does not exist — skipping schema grant';
        RAISE NOTICE 'role webhook does not exist — skipping schema permission';
    END IF;
END;
$migration$;
