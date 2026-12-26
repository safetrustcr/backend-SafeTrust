#!/usr/bin/env bash
# Least-privilege PostgreSQL roles for the SafeTrust stack.
#
# Runs as the postgres superuser when the data directory is empty
# (docker-entrypoint-initdb.d), and bin/start re-runs it on every start — the
# script is idempotent — so an existing volume also gets these roles.
#
# Roles:
#   postgres         admin — migrations only (bin/start, migrate-test), never a
#                    running service
#   hasura           Hasura data source — tenant schemas (safetrust,
#                    hotel_industry) only; never superuser
#   hasura_metadata  owns the separate hasura_metadata database (Hasura catalog)
#   mpp              MPP PostgreSQL store — only the MPP tables in safetrust
#   webhook          webhook — SELECT/INSERT/UPDATE/DELETE on safetrust; only
#                    booking-related access on hotel_industry;
#                    no CREATE, no superuser, no COPY … PROGRAM
#
# Passwords always come from the environment (Compose env or *_FILE secret);
# this file never contains a literal credential.
set -euo pipefail

: "${POSTGRES_USER:=postgres}"
: "${POSTGRES_DB:=postgres}"
: "${HASURA_DB_PASSWORD:?HASURA_DB_PASSWORD is required}"
: "${HASURA_METADATA_DB_PASSWORD:?HASURA_METADATA_DB_PASSWORD is required}"
: "${WEBHOOK_DB_PASSWORD:?WEBHOOK_DB_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 --quiet \
    --username "$POSTGRES_USER" \
    --dbname "$POSTGRES_DB" \
    -v app_db="$POSTGRES_DB" \
    -v hasura_password="$HASURA_DB_PASSWORD" \
    -v metadata_password="$HASURA_METADATA_DB_PASSWORD" \
    -v webhook_password="$WEBHOOK_DB_PASSWORD" <<'SQL'
-- ── Roles ────────────────────────────────────────────────────────────────────
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hasura') THEN
        CREATE ROLE hasura LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hasura_metadata') THEN
        CREATE ROLE hasura_metadata LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mpp') THEN
        CREATE ROLE mpp LOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook') THEN
        CREATE ROLE webhook LOGIN;
    END IF;
END
$$;

ALTER ROLE hasura
    WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE hasura_metadata
    WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE mpp
    WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE webhook
    WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE hasura SET statement_timeout = '30s';
ALTER ROLE hasura SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE mpp SET statement_timeout = '30s';
ALTER ROLE mpp SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE webhook SET statement_timeout = '30s';
ALTER ROLE webhook SET idle_in_transaction_session_timeout = '60s';

-- ── Connection scope ─────────────────────────────────────────────────────────
REVOKE ALL ON DATABASE :"app_db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"app_db" TO hasura, webhook;

-- Tenant databases are isolated from PUBLIC; only the service roles connect.
REVOKE CONNECT, TEMPORARY ON DATABASE safetrust FROM PUBLIC;
REVOKE CONNECT, TEMPORARY ON DATABASE hotel_industry FROM PUBLIC;
GRANT CONNECT ON DATABASE safetrust TO hasura, mpp, webhook;
GRANT CONNECT ON DATABASE hotel_industry TO hasura, webhook;

-- ── Hasura metadata lives in its own database, owned by hasura_metadata ──────
SELECT format('CREATE DATABASE %I OWNER %I', 'hasura_metadata', 'hasura_metadata')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'hasura_metadata')
\gexec
REVOKE ALL ON DATABASE hasura_metadata FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE hasura_metadata TO hasura_metadata;

-- ── Tenant schemas ───────────────────────────────────────────────────────────
-- Migrations run as the hasura role, which has no CREATE on the database, and
-- extensions need the superuser (or database CREATE for trusted ones). Install
-- them here so each migration's CREATE EXTENSION IF NOT EXISTS is a no-op.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS safetrust;
CREATE SCHEMA IF NOT EXISTS hotel_industry;

GRANT USAGE ON SCHEMA safetrust, hotel_industry TO hasura;
GRANT USAGE ON SCHEMA safetrust TO webhook;

-- Hasura owns the tables it tracks, but on a database that was migrated by the
-- admin role these grants are what let it read and write them.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA safetrust, hotel_industry TO hasura;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA safetrust, hotel_industry TO hasura;

-- The webhook gets DML on safetrust tables and narrowly scoped booking access
-- on hotel_industry; it has no CREATE, TRUNCATE, REFERENCES, or TRIGGER grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA safetrust TO webhook;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA safetrust TO webhook;

-- Future tables created by the hasura role (i.e. by migrations) inherit the
-- webhook grants, so a new tenant table needs no manual GRANT.
ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA safetrust
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO webhook;
ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA safetrust
    GRANT USAGE, SELECT ON SEQUENCES TO webhook;

-- CREATE on the tenant schemas and `public` is granted only while applying
-- migrations. Hasura owns application objects so migrations can alter them;
-- ownership also permits DDL on those objects outside that window.
-- tests/db/assert-webhook-role.sh checks that webhook remains DDL-restricted.
GRANT USAGE ON SCHEMA public TO hasura;

-- Legacy migrations create some objects unqualified in public before the
-- safetrust schema migration updates Hasura's search_path.
ALTER ROLE hasura SET search_path TO public;
ALTER ROLE webhook SET search_path TO safetrust, public;
SQL

# Each tenant has its own extensions, schemas, and grants. Reapplying this
# block also repairs existing database volumes before migrations run.
for tenant_db in safetrust hotel_industry; do
    tenant_schema="$tenant_db"
    psql -v ON_ERROR_STOP=1 --quiet \
        --username "$POSTGRES_USER" \
        --dbname "$tenant_db" \
        -v tenant_schema="$tenant_schema" \
        -v schema_owner="$POSTGRES_USER" <<'SQL'
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE SCHEMA IF NOT EXISTS :"tenant_schema" AUTHORIZATION :"schema_owner";
ALTER SCHEMA :"tenant_schema" OWNER TO :"schema_owner";
GRANT USAGE ON SCHEMA :"tenant_schema" TO hasura;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA :"tenant_schema", public TO hasura;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA :"tenant_schema", public TO hasura;

CREATE SCHEMA IF NOT EXISTS hdb_catalog AUTHORIZATION hasura;
GRANT USAGE ON SCHEMA hdb_catalog TO hasura;
ALTER SCHEMA hdb_catalog OWNER TO hasura;

DO $$
DECLARE
    object_record record;
BEGIN
    FOR object_record IN
        SELECT c.relkind, format('%I.%I', n.nspname, c.relname) AS object_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'hdb_catalog'
          AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    LOOP
        CASE object_record.relkind
            WHEN 'S' THEN
                EXECUTE format('ALTER SEQUENCE %s OWNER TO hasura', object_record.object_name);
            WHEN 'v' THEN
                EXECUTE format('ALTER VIEW %s OWNER TO hasura', object_record.object_name);
            WHEN 'm' THEN
                EXECUTE format('ALTER MATERIALIZED VIEW %s OWNER TO hasura', object_record.object_name);
            WHEN 'f' THEN
                EXECUTE format('ALTER FOREIGN TABLE %s OWNER TO hasura', object_record.object_name);
            ELSE
                EXECUTE format('ALTER TABLE %s OWNER TO hasura', object_record.object_name);
        END CASE;
    END LOOP;

    FOR object_record IN
        SELECT p.prokind, p.oid::regprocedure AS signature
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'hdb_catalog'
          AND p.prokind IN ('f', 'p')
    LOOP
        EXECUTE format(
            'ALTER %s %s OWNER TO hasura',
            CASE object_record.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
            object_record.signature
        );
    END LOOP;
END
$$;

-- Existing migrations may alter objects created by the former postgres source.
-- Transfer application objects (but not extension-owned objects) to hasura.
SELECT format(
    'ALTER %s %s OWNER TO hasura',
    CASE c.relkind
        WHEN 'S' THEN 'SEQUENCE'
        WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW'
        WHEN 'f' THEN 'FOREIGN TABLE'
        ELSE 'TABLE'
    END,
    c.oid::regclass
)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN (:'tenant_schema', 'public')
  AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  AND NOT EXISTS (
      SELECT 1
      FROM pg_depend d
      WHERE d.classid = 'pg_class'::regclass
        AND d.objid = c.oid
        AND d.deptype = 'e'
  )
ORDER BY CASE WHEN c.relkind = 'S' THEN 1 ELSE 0 END, c.oid
\gexec

SELECT format(
    'ALTER %s %s OWNER TO hasura',
    CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
    p.oid::regprocedure
)
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN (:'tenant_schema', 'public')
  AND p.prokind IN ('f', 'p')
  AND NOT EXISTS (
      SELECT 1
      FROM pg_depend d
      WHERE d.classid = 'pg_proc'::regclass
        AND d.objid = p.oid
        AND d.deptype = 'e'
  )
\gexec

ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA :"tenant_schema"
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO hasura;
ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA :"tenant_schema"
    GRANT USAGE, SELECT ON SEQUENCES TO hasura;
SQL

    if [[ "$tenant_db" == safetrust ]]; then
        psql -v ON_ERROR_STOP=1 --quiet \
            --username "$POSTGRES_USER" \
            --dbname "$tenant_db" <<'SQL'
CREATE EXTENSION IF NOT EXISTS pg_trgm;
GRANT USAGE ON SCHEMA safetrust, public TO webhook;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA safetrust TO webhook;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA safetrust TO webhook;
ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA safetrust
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO webhook;
ALTER DEFAULT PRIVILEGES FOR ROLE hasura IN SCHEMA safetrust
    GRANT USAGE, SELECT ON SEQUENCES TO webhook;
SQL
    fi
done

psql -v ON_ERROR_STOP=1 --quiet \
    --username "$POSTGRES_USER" \
    --dbname hotel_industry <<'SQL'
DO $$
BEGIN
    IF to_regclass('hotel_industry.escrow_transactions') IS NOT NULL
       AND to_regclass('hotel_industry.escrow_transaction_users') IS NOT NULL
       AND to_regclass('hotel_industry.conversations') IS NOT NULL
       AND to_regclass('hotel_industry.messages') IS NOT NULL THEN
        EXECUTE 'GRANT USAGE ON SCHEMA hotel_industry TO webhook';
        EXECUTE 'GRANT SELECT ON hotel_industry.escrow_transactions, hotel_industry.escrow_transaction_users TO webhook';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE ON hotel_industry.conversations TO webhook';
        EXECUTE 'GRANT SELECT, INSERT ON hotel_industry.messages TO webhook';
    END IF;
END
$$;
SQL

# Grant the service roles their existing tenant objects before rotating passwords.
psql -v ON_ERROR_STOP=1 --quiet \
    --username "$POSTGRES_USER" \
    --dbname "$POSTGRES_DB" \
    -v hasura_password="$HASURA_DB_PASSWORD" \
    -v metadata_password="$HASURA_METADATA_DB_PASSWORD" \
    -v webhook_password="$WEBHOOK_DB_PASSWORD" <<'SQL'
ALTER ROLE hasura PASSWORD :'hasura_password';
ALTER ROLE hasura_metadata PASSWORD :'metadata_password';
ALTER ROLE webhook PASSWORD :'webhook_password';
SQL

echo "[init-roles] ensured roles hasura, hasura_metadata, mpp, webhook (non-superuser)"
