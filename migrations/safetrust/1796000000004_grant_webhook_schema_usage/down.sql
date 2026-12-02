DO $migration$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook') THEN
        EXECUTE 'REVOKE USAGE ON SCHEMA safetrust FROM webhook';
    END IF;
END;
$migration$;
