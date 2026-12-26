-- Database hardening for the hotel_industry tenant:
--   1. pin search_path on every hotel_industry function and remove the default
--      PUBLIC EXECUTE grant.

-- New functions created in this schema start with EXECUTE revoked from PUBLIC.
ALTER DEFAULT PRIVILEGES IN SCHEMA hotel_industry REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

DO $$
DECLARE
  fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'hotel_industry'
      AND p.prokind IN ('f', 'p')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = hotel_industry, public', fn);
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO hasura, webhook, postgres', fn); -- security-reviewed: grant EXECUTE to the service roles after removing PUBLIC
  END LOOP;
END
$$;
