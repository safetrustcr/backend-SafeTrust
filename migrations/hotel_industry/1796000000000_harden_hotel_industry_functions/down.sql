-- Revert the hotel_industry function hardening. Role timeouts remain managed
-- by the administrative Docker initialization path.

ALTER DEFAULT PRIVILEGES IN SCHEMA hotel_industry GRANT EXECUTE ON FUNCTIONS TO PUBLIC; -- security-reviewed: revert the default-privilege change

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
    EXECUTE format('ALTER FUNCTION %s RESET search_path', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', fn); -- security-reviewed: revert PUBLIC EXECUTE removal
  END LOOP;
END
$$;
