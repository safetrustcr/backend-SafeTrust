#!/usr/bin/env bash
# Runs once, on first initialisation of the Postgres data volume.
# Creates one database per tenant so tenants share no schema, extensions or
# connection target. Keep this list in sync with metadata/tenants/*.
set -euo pipefail

for db in safetrust hotel_industry; do
  echo "[init] creating tenant database: $db"
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -v tenant_db="$db" <<'SQL'
SELECT format('CREATE DATABASE %I', :'tenant_db')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'tenant_db')
\gexec

REVOKE CONNECT, TEMPORARY ON DATABASE :"tenant_db" FROM PUBLIC;
SQL
  psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" \
    -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"' \
    -c 'CREATE EXTENSION IF NOT EXISTS postgis'
done
