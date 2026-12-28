# Multi-Tenant Architecture

SafeTrust exposes a single Hasura GraphQL endpoint backed by one PostgreSQL
instance. The database is split into two named schemas, each mapped to its own
Hasura **source**. This document explains why the split exists, how it works,
and the conventions contributors must follow.

---

## Table of Contents

- [Why two schemas?](#why-two-schemas)
- [Schema overview](#schema-overview)
- [Row-level security decision](#row-level-security-decision)
- [Three-layer escrow hierarchy](#three-layer-escrow-hierarchy)
- [Deployment flow](#deployment-flow)
- [YAML metadata file naming](#yaml-metadata-file-naming)
- [Admin secret security](#admin-secret-security)
- [Running one tenant vs both](#running-one-tenant-vs-both)

---

## Why two schemas?

SafeTrust has two product lines sharing one database:

| Tenant | Schema | Domain |
|---|---|---|
| `safetrust` | `safetrust` | Apartment rentals with P2P escrow |
| `hotel_industry` | `hotel_industry` | Hotel room reservations with escrow |

Using separate PostgreSQL schemas gives each tenant hard namespace isolation:
a `SELECT * FROM reservations` executed in the `safetrust` search path never
touches `hotel_industry.reservations`. Row-level security policies in Hasura
reinforce this via the `X-Hasura-Tenant-Id` claim on every JWT.

Each tenant has its own PostgreSQL database on the same instance: `safetrust`
and `hotel_industry`. Hasura sources read `SAFETRUST_DATABASE_URL` and
`HOTEL_INDUSTRY_DATABASE_URL`; the webhook has one pool per tenant
(`POSTGRES_SAFETRUST_DB` / `POSTGRES_HOTEL_INDUSTRY_DB`). The Hasura metadata
stays in the default `postgres` database because it is shared by both sources.
No SQL statement may name both schemas, since PostgreSQL cannot join across
databases.

### How the databases are created

`docker/postgres-init/01-create-tenant-databases.sh` is mounted at
`/docker-entrypoint-initdb.d` and creates both databases and their extensions
(`uuid-ossp`, `postgis`) before any migration runs. It runs only on an empty
volume, so development volumes need `bin/start --reset safetrust hotel_industry`.

### Moving an existing deployment

Existing data lives in the `postgres` database. Stop every service that writes
to it (webhook, Hasura, any clients) before you start, and keep them stopped
until the new databases are verified: a write made after a dump is not copied,
and dropping the old schema would lose it.

Create the databases with their extensions, then copy each schema across.
Run the block in a fail-fast shell: `set -euo pipefail` makes the loop stop if
`pg_dump` or `psql` fails (without `pipefail`, a failed dump feeds `psql` empty
input and the pipeline reports success), and `ON_ERROR_STOP=1` stops `psql`
itself on the first SQL error:

```bash
set -euo pipefail
createdb -U postgres safetrust && createdb -U postgres hotel_industry
for db in safetrust hotel_industry; do
  psql -U postgres -v ON_ERROR_STOP=1 -d "$db" -c 'CREATE EXTENSION IF NOT EXISTS "uuid-ossp"; CREATE EXTENSION IF NOT EXISTS postgis;'
  pg_dump -U postgres -n "$db" postgres | psql -U postgres -v ON_ERROR_STOP=1 -d "$db"
done
```

If a copy fails partway, the destination is partially restored. Before retrying,
drop and recreate it (`dropdb -U postgres <tenant> && createdb -U postgres <tenant>`,
then re-add the extensions), so a retry never runs on top of half-copied data.
The old schemas in `postgres` are not touched by the copy.

Hasura tracks applied migrations in its catalog state, which also lives in the
`postgres` database. Because the schemas are copied rather than re-created,
mark the existing migrations as applied so they are not replayed. The CLI talks
to a running Hasura, so start an administrative instance first: bring up only
Postgres and Hasura (not the webhook or any client) with the new
`SAFETRUST_DATABASE_URL` / `HOTEL_INDUSTRY_DATABASE_URL`, keep it unreachable
from application traffic (internal network, no published public port), and
use the admin secret. Then run
`hasura migrate apply --skip-execution --database-name <tenant> --version <version>`
for each version, or `hasura migrate status --database-name <tenant>` to check.
Stop that instance's exposure only once the state matches.

Then set the new env vars and restart. `bin/start` registers each source with
`replace_configuration: true`, so sources in existing Hasura metadata are repointed from
`PG_DATABASE_URL` to the tenant URLs. Drop the old schemas from `postgres`
once verified.

---

## Schema overview

```
PostgreSQL (single instance)
├── safetrust schema
│   ├── users, user_wallets, roles, user_roles
│   ├── apartments, apartment_images
│   ├── reservations, bid_requests, bid_status_histories
│   ├── pricing_rules, pricing_overrides
│   ├── conversations, messages
│   ├── trustless_work_escrows          ← blockchain mirror
│   ├── escrow_milestones               ← release schedule
│   ├── escrow_transactions             ← business log
│   └── trustless_work_webhook_events
└── hotel_industry schema
    ├── users, users_wallets
    ├── hotels, hotel_members, hotel_images
    ├── room_types, rooms, room_images
    ├── reservations
    ├── pricing_rules
    ├── conversations, messages
    ├── escrow_transactions             ← hotel-specific escrow log
    └── escrow_transaction_users
```

---

## Row-level security decision

**Decision: PostgreSQL row-level security (RLS) is not enabled for now — no
table carries an RLS policy today.**

Tenants are isolated by schema: `safetrust` and `hotel_industry` are separate
schemas, each mapped to its own Hasura source, so a query on one schema's
search path cannot reach the other. After issue #758 that isolation becomes
physical — each tenant moves to its own database.

Within a tenant, users are separated at the Hasura layer. Row-level rules are
expressed as Hasura table permissions driven by JWT claims (for example
`X-Hasura-User-Id`), and the webhook re-checks ownership on every write it
handles. Every application request reaches Postgres through Hasura or the
webhook, so those two layers are the enforcement point today; a direct SQL
connection is not part of the request path.

The two tenants identify the caller differently. `safetrust` rules compare
`X-Hasura-User-Id`, the `safetrust.users.id`. Hotel users have UUID ids and are
linked by `firebase_uid`, so `hotel_industry` rules compare
`X-Hasura-Firebase-Uid`. The webhook writes both claims (`syncClaims`), because
a reconciled legacy account can keep a `safetrust.users.id` that is not its
Firebase UID.

### Why not RLS yet

- Schema separation (and, after #758, database separation) already gives hard
  tenant isolation without per-row predicates.
- The webhook connects with a single privileged role, so RLS policies would not
  bind it; the webhook's own ownership checks are what constrain writes.
- Enabling RLS adds policies, role plumbing, and ongoing maintenance that
  currently buy little beyond the layers above.

### What would have to change to revisit

Reopen this decision if any of the following becomes true:

- Tenant data is co-located in one schema — for example a shared `tenant_id`
  column instead of separate schemas.
- The webhook stops connecting as a privileged, RLS-bypassing role and instead
  issues per-user database sessions.
- A shared-schema model is adopted, where rows from different tenants live in
  the same tables and are told apart only by a column.

At that point every table would need RLS enabled, a policy per access role, and
an operating role that does not bypass RLS.

RLS is defense-in-depth: it can be layered on later without changing the
schema-split architecture, so this decision is intentionally reversible.

---

## Three-layer escrow hierarchy

### safetrust tenant

The `safetrust` escrow model has three tiers:

1. **`trustless_work_escrows`** — A mirror of the Soroban smart-contract state
   on the Stellar blockchain. Each row corresponds to one on-chain escrow and
   records the contract address, the wallet roles (`marker`, `approver`,
   `releaser`, `resolver`), current `status`, and `balance`. This table is the
   source of truth for what the blockchain says.

2. **`escrow_milestones`** — The release schedule for `multi_release` escrows.
   Each milestone (`check_in`, `check_out`, …) has its own `amount`,
   `due_date`, and approval/release timestamps. Milestones reference
   `trustless_work_escrows` via `escrow_id`.

3. **`escrow_transactions`** — SafeTrust's business-level log. Records the HTTP
   interactions with the TrustlessWork API (request type, status code, payload),
   links back to a `bid_request`, and tracks cancellation and refund state.

```mermaid
flowchart TD
    subgraph safetrust schema
        TWE[trustless_work_escrows\nBlockchain mirror\nSoroban contract state\nstatus balance marker approver]
        EM[escrow_milestones\nRelease schedule\ncheck_in check_out flags]
        ET[escrow_transactions\nSafeTrust business log\nbooking metadata]
    end

    subgraph hotel_industry schema
        HE[hotel_industry.escrow_transactions\nHotel-specific escrow log]
        HR[hotel_industry.reservations\nRoom booking records]
        HH[hotel_industry.hotels\nHotel properties]
    end

    subgraph Hasura Sources
        S1[Source: safetrust\nGraphQL: default namespace]
        S2[Source: hotel_industry\nGraphQL: hotel_industry_ prefix]
    end

    TWE -->|contract_id FK| EM
    TWE -->|contract_id FK| ET
    HR -->|escrow_id FK| HE

    S1 --> TWE
    S1 --> EM
    S1 --> ET
    S2 --> HE
    S2 --> HR
    S2 --> HH
```

### hotel_industry tenant

The hotel model is flatter:

- `hotels` → `rooms` → `reservations` → `escrow_transactions`

`hotel_industry.escrow_transactions.reservation_id` is a foreign key to
`hotel_industry.reservations.id`. There is no milestone layer; the hotel tenant
uses single-release escrows for deposit settlement.

---

## Deployment flow

`bin/start` orchestrates the full stack bring-up in a fixed sequence:

```mermaid
flowchart LR
    A([bin/start\nsafetrust hotel_industry]) --> B[Register sources\npg_add_source × 2]
    B --> C[Apply migrations\nsafetrust/ + hotel_industry/]
    C --> D[Deploy metadata\nsetup-tenant.sh × 2]
    D --> E[Apply global GraphQL allowlist]
    E --> F[Apply seeds\nseeds/safetrust/ + seeds/hotel_industry/]
    F --> G([GraphQL ready\nlocalhost:8080/v1/graphql])
```

**Step-by-step:**

| Step | What happens |
|---|---|
| Start containers | `docker compose up -d --build` starts `postgres`, `graphql-engine`, `hasura-proxy`, and `webhook` |
| Health check | Polls `GET /healthz` up to 3 minutes before continuing |
| Register sources | `pg_add_source` is called twice — once per tenant — each with its own `<TENANT>_DATABASE_URL` |
| Apply migrations | `hasura migrate apply --database-name <tenant>` runs versioned SQL for each schema |
| Deploy tenant metadata | `metadata/setup-tenant.sh <tenant>` tracks that tenant's table/function YAML in Hasura |
| Apply global allowlist | `bin/start` applies collections for all tenant sources retained in Hasura metadata once after the requested tenants are tracked |
| Apply seeds | Seed SQL files run inside PostgreSQL transactions; both tenants run concurrently |

Each seed file is wrapped in `BEGIN`/`COMMIT`. A failed file rolls back
completely. Re-running `bin/start` without `--reset` is safe because seed
inserts use conflict-safe patterns.

---

## YAML metadata file naming

Contributors frequently ask why the safetrust metadata files are named
`public_*.yaml` when the tables now live in the `safetrust` schema.

**Short answer:** the filenames are frozen snapshots from before the schema
migration. Renaming them would break the `!include` references in
`tables.yaml` without providing any functional benefit.

**Long answer:**

1. All safetrust tables were originally created in the `public` schema.
   Hasura's CLI generates YAML filenames using the pattern
   `<schema>_<table>.yaml` — so they were named `public_users.yaml`,
   `public_apartments.yaml`, etc.

2. Migration `1779300000001_migrate_to_safetrust_schema` used
   `ALTER TABLE … SET SCHEMA safetrust` to move every table atomically.
   The actual `schema` declaration inside each YAML file was updated to
   reflect the new location:

   ```yaml
   # public_escrow_transactions.yaml  (filename unchanged)
   table:
     name: escrow_transactions
     schema: safetrust   # ← points to the correct schema after migration
   ```

3. `tables.yaml` references files by their filesystem path:

   ```yaml
   - "!include public_escrow_transactions.yaml"
   - "!include public_escrow_milestones.yaml"
   - "!include public_trustless_work_escrows.yaml"
   # … and so on for every public_*.yaml file
   ```

   Renaming the files would require updating every `!include` line in
   `tables.yaml` with no functional gain. The `public_` prefix is
   therefore purely historical and carries no semantic meaning today.

4. The `hotel_industry` tenant was designed after the migration, so its files
   use the correct `hotel_industry_*.yaml` naming convention from the start.
   This inconsistency is intentional and will not be "fixed."

**Practical rule:** when you add a new table to the `safetrust` tenant, name
its metadata file `public_<table_name>.yaml` to stay consistent with the
existing pattern, and set `schema: safetrust` inside the file.

---

## Admin secret security

Hasura event triggers call the webhook service over HTTP. To authenticate those
calls, each event trigger injects the Hasura admin secret as a request header:

```yaml
# from metadata/tenants/safetrust/databases/tables/public_escrow_transactions.yaml
event_triggers:
  - name: on_escrow_created
    webhook: "{{WEBHOOK_URL}}/events/escrow-created"
    headers:
      - name: x-hasura-admin-secret
        value_from_env: HASURA_GRAPHQL_ADMIN_SECRET
```

The admin secret grants **unrestricted access to every GraphQL operation and
Hasura metadata API**, bypassing all row-level security and permission rules.
Anyone who holds it can read, write, or delete any row in any tenant.

### Runtime injection and rotation

The secret is provided at runtime as `HASURA_ADMIN_SECRET`:

- `docker-compose.yml` maps it to Hasura's server-side
  `HASURA_GRAPHQL_ADMIN_SECRET` and passes `HASURA_ADMIN_SECRET` to the webhook.
- `bin/start`, `metadata/setup-tenant.sh`, and `metadata/deploy-tenant.sh`
  read it from the environment and fail closed when it is absent.
- CI reads it from the GitHub Actions secret store.
- Production must read it from the cloud secret manager.

No file in this repository contains a default or fallback admin secret. To
rotate the secret, generate a new value in the Hasura Cloud dashboard, update
the GitHub Actions secret and cloud secret manager, redeploy Hasura and the
webhook, then confirm the old value is rejected by both. Run a repository-wide
grep for the old value and for hardcoded admin secrets before merging.

### Why `NEXT_PUBLIC_HASURA_ADMIN_SECRET` must never exist

Next.js (and any browser-executed JavaScript framework) exposes any environment
variable prefixed with `NEXT_PUBLIC_` directly to the client. That means the
variable's value is embedded verbatim in the compiled JavaScript bundle and is
visible to every visitor via browser DevTools → Sources, or by fetching the
bundle directly.

If `NEXT_PUBLIC_HASURA_ADMIN_SECRET` were set:

- The secret would be readable in plain text by anyone who loads the site.
- An attacker could use it to bypass every row-level security rule in Hasura.
- They could read, insert, update, or delete any row in either tenant with no
  rate limiting and no audit trail enforced by JWT claims.
- The webhook service's event-trigger authentication would also be compromised.

**The correct split:**

| What | Where it lives | Why |
|---|---|---|
| Admin secret | `HASURA_ADMIN_SECRET` environment variable (local `.env`, CI secret store, or cloud secret manager) | Never committed and never sent to browsers |
| JWT secret | Hasura config (`HASURA_GRAPHQL_JWT_SECRET`) | Used to verify tokens; also server-only |
| User JWT | Issued by Firebase, stored in the browser | Scoped by role; cannot escalate privileges |

The frontend authenticates end-users with Firebase JWTs. Hasura validates those
tokens and enforces row-level rules. The admin secret never leaves the server
boundary.

---

## Running one tenant vs both

```bash
# Start only the safetrust tenant
bin/start safetrust

# Start both tenants (typical for full local development)
bin/start safetrust hotel_industry
```

When a single tenant name is passed, only that tenant's migrations, metadata,
and seeds are applied. The other schema is not touched. This is useful for:

- Faster iteration on safetrust-only features.
- CI pipelines that test one tenant at a time.
- Debugging a migration without risk of affecting the other tenant's seed data.

`--reset` wipes Docker volumes entirely (both tenants are rebuilt from
scratch):

```bash
bin/start --reset safetrust hotel_industry
```

`--restart` recreates containers while keeping the database volumes intact:

```bash
bin/start --restart safetrust
```
