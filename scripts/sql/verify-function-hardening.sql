-- verify-function-hardening.sql
--
-- CI gate that independently asserts the FINAL state of the test database:
-- every function/procedure in the tenant schemas `safetrust` and
-- `hotel_industry` must have a fixed `search_path` pinned on it, PUBLIC must
-- not be able to EXECUTE it, and no application function may sit in `public`.
--
-- Run with:
--   psql -v ON_ERROR_STOP=1 -f /verify-function-hardening.sql
--
-- Any violation raises an EXCEPTION, which makes psql exit non-zero and fails
-- the CI step. Read-only: this script only inspects the system catalogs.

DO $$
DECLARE
  missing_search_path text;
  public_executable text;
BEGIN
  -- The extensions schema is created by the SafeTrust migration, not the
  -- hotel_industry migration.
  IF current_database() = 'safetrust'
     AND NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
    RAISE EXCEPTION 'extensions schema violation: schema "extensions" does not exist';
  END IF;

  -- 1. Any function/procedure in the two tenant schemas whose effective
  --    configuration does not pin a search_path setting.
  SELECT string_agg(format('%I.%I', n.nspname, p.proname), ', ' ORDER BY n.nspname, p.proname)
  INTO missing_search_path
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('safetrust', 'hotel_industry')
    AND p.prokind IN ('f', 'p')
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS c
      WHERE c LIKE 'search_path=%'
    );

  IF missing_search_path IS NOT NULL THEN
    RAISE EXCEPTION 'function search_path violation: %', missing_search_path;
  END IF;

  -- 2. Any function/procedure in the two tenant schemas that PUBLIC can still
  --    EXECUTE. A NULL proacl means the default ACL applies, which grants
  --    EXECUTE to PUBLIC (grantee = 0).
  SELECT string_agg(format('%I.%I', n.nspname, p.proname), ', ' ORDER BY n.nspname, p.proname)
  INTO public_executable
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('safetrust', 'hotel_industry')
    AND p.prokind IN ('f', 'p')
    AND EXISTS (
      SELECT 1
      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS a
      WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    );

  IF public_executable IS NOT NULL THEN
    RAISE EXCEPTION 'function PUBLIC execute violation: %', public_executable;
  END IF;

  -- 3. Application functions must live in a tenant schema, where checks 1 and
  --    2 apply. Functions in `public` that do not belong to an extension
  --    (PostGIS and the like) escape both checks.
  SELECT string_agg(format('public.%I', p.proname), ', ' ORDER BY p.proname)
  INTO public_executable
  FROM pg_proc p
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.prokind IN ('f', 'p')
    AND NOT EXISTS (
      SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
    );

  IF public_executable IS NOT NULL THEN
    RAISE EXCEPTION 'application functions in schema public: %', public_executable;
  END IF;
END;
$$;
