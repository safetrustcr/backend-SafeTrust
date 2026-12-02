
<div align="center">
  <img src="https://raw.githubusercontent.com/safetrustcr/frontend-SafeTrust/develop/public/img/logo.png" alt="SafeTrust Logo" width="90" />

  # 🛡️ backend-SafeTrust
  **⚡ Hasura GraphQL · 🐘 PostgreSQL · 🪝 Webhook Service · 🏢 Multi-tenant**

  [![License: MIT](https://img.shields.io/badge/License-MIT-orange.svg)](https://opensource.org/licenses/MIT)
  [![Hasura](https://img.shields.io/badge/Hasura-GraphQL-1EB4D4?logo=hasura)](https://hasura.io)
  [![Stellar](https://img.shields.io/badge/Stellar-Blockchain-7B2BF9?logo=stellar)](https://stellar.org)
  [![🔐 TrustlessWork](https://img.shields.io/badge/🔐_TrustlessWork-EaaS-00C2A8)](https://docs.trustlesswork.com/trustless-work)
  [![💧 Drips Wave](https://img.shields.io/badge/💧_Drips-Wave-7B2BF9)](https://www.drips.network/wave)
  [![🦊 GrantFox](https://img.shields.io/badge/🦊_GrantFox-GrantFox-FF6B00)](https://grantfox.xyz/)
</div>

---

## 📖 Table of Contents
- [🔍 What is this repo?](#-what-is-this-repo)
- [🚀 Quick Start](#-quick-start)
  - [Prerequisites](#prerequisites)
  - [1. Set up environment variables](#1-set-up-environment-variables)
  - [2. 🔮 Start everything](#2--start-everything)
  - [Reset the database](#reset-the-database)
  - [Rollback migrations](#rollback-migrations)
- [🏗️ Metadata Architecture](#️-metadata-architecture)
- [📚 Documentation](#-documentation)
- [🛠️ Manual Commands (optional)](#️-manual-commands-optional)
- [🥋🔬 Karate Tests](#-karate-tests)
- [🤝 Contributing](#-contributing)
- [📄 License](#-license)

---

## 🔍 What is this repo?

The backend infrastructure for **SafeTrust** — a decentralized P2P escrow platform for rental transactions on the Stellar blockchain. This repo contains:

- ⚡ **Hasura GraphQL Engine** — auto-generated API with JWT auth and row-level permissions
- 🐘 **PostgreSQL** — multi-tenant schema (`safetrust` + `hotel_industry`)
- 🪝 **Webhook service** — Node/Express, handles Firebase auth sync and escrow lifecycle events
- 📂 **Migrations + seeds** — versioned schema and dev data for both tenants

---

## 🚀 Quick Start

### Prerequisites

| Tool | Version |
|---|---|
| Docker + Docker Compose | ≥ 24 |
| Hasura CLI | ≥ 2.x |
| curl | any |

> 💡 **Windows Note:** Run `bin/start` inside WSL (Ubuntu) or Git Bash.

### 1. Set up environment variables

```bash
cp .env.example .env

```

Fill in `.env` before running anything:

```dotenv
# Required — no defaults; the stack fails fast without them
POSTGRES_PASSWORD=your_postgres_password

# Least-privilege runtime roles, created on the first start (see
# docs/infra/bin-start.md). Use URL-safe passwords: they end up in connection URLs.
HASURA_DB_PASSWORD=your_hasura_password
HASURA_METADATA_DB_PASSWORD=your_metadata_password
WEBHOOK_DB_PASSWORD=your_webhook_password

# Required. Generate a strong random value; never commit a real secret.
HASURA_ADMIN_SECRET=

# Must be valid JSON, key ≥ 32 characters for HS256
HASURA_GRAPHQL_JWT_SECRET={"type":"HS256","key":"replace-with-min-32-char-secret-here"}

HASURA_EVENT_SECRET=your_event_secret

```

> ⚠️ `HASURA_GRAPHQL_JWT_SECRET` must be valid JSON with a key of at least 32 characters. `start` will fail if this is malformed.
>
> ⚠️ `HASURA_ADMIN_SECRET` is required and has no default. `bin/start`, the webhook, and the metadata scripts fail closed when it is missing. In CI and production, inject it from the GitHub Actions secret store or your cloud secret manager instead of `.env`.
>
> When running the webhook with `NODE_ENV=production`, also provide
> `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, and `FIREBASE_PRIVATE_KEY`.
> Compose forwards these values to the webhook; keep the private key in your
> secret manager rather than committing it.

The webhook exposes `/health/live` for process liveness and `/health/ready`
for Firebase and PostgreSQL readiness. PostgreSQL connection acquisition and
query timeouts are configurable with `DB_CONNECTION_TIMEOUT_MS` (default
`5000`) and `DB_QUERY_TIMEOUT_MS` (default `30000`). The one native module,
the opt-in `x402-processor` addon, is loaded only when an x402 payment is
validated; it does not gate liveness or readiness.

### 2. 🔮 Start everything

```bash
bin/start tenant-name tenant-name

```

`start` runs in order:

| Step | Action |
| --- | --- |
| 1 | Start `postgres`, `graphql-engine`, `webhook` containers |
| 2 | Poll `GET /healthz` until Hasura is ready (up to 2 min) |
| 3 | Register a Hasura database source per tenant |
| 4 | Apply migrations per tenant, one tenant at a time |
| 5 | Build and deploy tenant metadata, all tenants in parallel |
| 6 | Reload Hasura metadata |
| 7 | Apply seeds per tenant with `hasura seed apply` |
| 8 | Check Hasura, PostgreSQL and the webhook, then print one `DEPLOYMENT SUMMARY` |

The summary shows each tenant's time per phase and status, the shared steps,
the total time and the health checks. Every run also writes per-tenant logs to
`tests/results/bin-start/<run-id>/` and a JSON report to
`tests/results/bin-start-report.json`. See [bin/start](docs/infra/bin-start.md)
for the summary format, `--verbose`, and troubleshooting.

Seed inserts use conflict-safe or stable-key cleanup patterns, making
`bin/start` safe to rerun without `docker compose down -v`.

**Target a specific tenant:**

```bash
bin/start safetrust                 # one tenant
bin/start safetrust hotel_industry # both explicitly

```

### Reset the database

```bash
bin/start --reset safetrust

```

`--reset` removes the Docker volumes before starting, so tenant data is
recreated by migrations and seeds. To recreate the containers while keeping
the database volumes, use:

```bash
bin/start --restart safetrust
```

### Rollback migrations

```bash
# Rollback safetrust migrations:
hasura migrate apply \
  --endpoint http://localhost:8080 \
  --admin-secret "$HASURA_ADMIN_SECRET" \
  --database-name safetrust \
  --down all

# Rollback hotel_industry migrations:
hasura migrate apply \
  --endpoint http://localhost:8080 \
  --admin-secret "$HASURA_ADMIN_SECRET" \
  --database-name hotel_industry \
  --down all

```

---

## 🏗️ Metadata Architecture

```bash
metadata/
├── base/                ← shared Hasura config across all tenants
├── tenants/
│   ├── safetrust/       ← apartments, escrows, users, wallets
│   └── hotel_industry/  ← hotels, rooms, reservations, escrow_transactions
├── build/               ← generated output (tenants merged with base), ready to deploy
├── build-metadata.sh
├── deploy-tenant.sh
└── setup-tenant.sh      ← runs build + deploy in one command ✅

```

### SafeTrust user profile permissions

The `host` role can read only its own user's `display_name` and `avatar_url`,
scoped by `id = x-hasura-user-id`. Host access does not include the user's
email, ID, host flag, or timestamps. No cross-user profile relationship is
currently authorized; add a separately scoped permission only when its
business rule is defined. This permission supports the host self-profile
workflow: reading back the display name and avatar that the host can update
on their own account. Those presentation fields are the minimum needed for
that workflow; it does not require access to contact details, account
identifiers, timestamps, or another user's profile. This follows the minimum
profile-access policy in [issue #668](https://github.com/safetrustcr/backend-SafeTrust/issues/668).
The guest role's self-only row filter is unchanged.

In Hasura, `filter: {}` means all rows are permitted for that role; it does
not mean no rows. The checked-in
[`public_users.yaml`](./metadata/tenants/safetrust/databases/tables/public_users.yaml)
currently has a self-only host filter, not an empty one. Its row restriction
also applies to list, primary-key, relationship, and aggregate query paths;
host aggregation is not enabled.

Hasura verifies Firebase ID tokens with the `HASURA_GRAPHQL_JWT_SECRET`
configured in [`.env.example`](./.env.example). [`claims.ts`](./webhook/src/services/claims.ts)
is the only writer of the `https://hasura.io/jwt/claims` namespace: it reads
`safetrust.user_roles` and writes `x-hasura-user-id`, `x-hasura-default-role`,
and `x-hasura-allowed-roles` with Firebase `setCustomUserClaims`, skipping the
write when the claims are already identical.

The claim flow is:

1. `POST /api/auth/sync-user` upserts the user and calls `syncClaims(uid)`. The
   response's `claimsUpdated` flag tells the client to call `getIdToken(true)`
   so the next ID token carries the claims.
2. Roles change through Hasura (admin insert/delete on `safetrust.user_roles`).
   The `on_user_roles_changed` event trigger in
   [`public_user_roles.yaml`](./metadata/tenants/safetrust/databases/tables/public_user_roles.yaml)
   POSTs the insert/delete event to `/webhooks/sync-claims`, authenticated with
   the `x-hasura-event-secret` header built from `HASURA_EVENT_SECRET`. The
   endpoint uses its own delivery-sized rate limit (`WEBHOOK_RATE_LIMIT_MAX`)
   instead of the shared public limiter.
3. Hasura reads the claims from the configured namespace on every request. An
   existing ID token keeps its old claims until the client refreshes it with
   `getIdToken(true)`.

A role name in metadata alone does not prove that ordinary clients cannot
claim `host`: deployment must verify that trusted token issuance sets
`X-Hasura-User-Id` to the authenticated user's ID and only grants `host` in
the allowed-role claims to authorized users. Do not use an admin-secret query
to validate row permissions; test with two actual authenticated host/guest
users after refreshing their tokens and with their supported claims.

Local metadata is not evidence of deployed state. Confirm the exported target
metadata after the HAS-02 metadata-deployment fix, then test the deployed
permissions. This repository does not establish whether the prior broader
host field list was ever deployed or reachable, so no deployed exposure or
breach is confirmed.

---

## 🛠️ Manual Commands (optional)

> `bin/start` handles all of these automatically. Use these only when targeting a specific step in isolation.

### Deploy metadata — single tenant

```bash
cd metadata
HASURA_ADMIN_SECRET="$HASURA_ADMIN_SECRET" ./setup-tenant.sh safetrust --endpoint http://localhost:8080

```

### Migrations — single tenant

```bash
hasura migrate apply \
  --database-name safetrust \
  --endpoint http://localhost:8080 \
  --admin-secret "$HASURA_ADMIN_SECRET"

```

### Apply a single version

```bash
hasura migrate apply \
  --database-name safetrust \
  --version <timestamp> \
  --type up \
  --endpoint http://localhost:8080 \
  --admin-secret "$HASURA_ADMIN_SECRET"

```

### Seeds — single tenant

```bash
hasura seed apply \
  --database-name safetrust \
  --endpoint http://localhost:8080 \
  --admin-secret "$HASURA_ADMIN_SECRET"

```

For the same transactional behavior as startup, use `bin/start` for seed
application rather than invoking `hasura seed apply` directly.

---


## 📚 Documentation

In-depth guides live in [`docs/`](docs/README.md).

| Document | What it covers |
|---|---|
| [SafeTrust Schema Migration Strategy](docs/history/safetrust-schema-migration.md) | Historical reference for moving SafeTrust tables from `public` to the `safetrust` schema, plus deployment and rollback sequences |

---

## 🥋🔬 Karate Tests

API tests using the [Karate framework](https://docs.karatelabs.io/), running in Docker.

```bash
bin/test # start karate testing
```

Reports are generated at:

- `tests/results/karate-summary.html`
- `tests/results/karate-tags.html`

**Add new tests:** Create `.feature` files in `tests/karate/features/` — picked up automatically.

**Config files:**

- `tests/karate/src/test/resources/karate-config.ts` (compiled to the JavaScript Karate loads)
- `docker-compose-test.yml`
- `Dockerfile.test`

> 📍`bin/test` uses an isolated `safetrust-test` Compose project and excludes the `@timing` benchmark, which requires a separate `bin/start safetrust` timing report. It runs `docker compose -p safetrust-test -f docker-compose-test.yml run --rm --build karate` internally.
> The test database applies migrations and then seeds both `safetrust` and
> `hotel_industry` before Karate starts, so integration tests run against the
> same seeded data that CI validates.

## TypeScript sources and builds

Webhook runtime code and tests live in `webhook/src/**/*.ts`. Production builds
exclude test files; `type-check` checks both runtime and test sources in strict mode.

```bash
npm --prefix webhook ci
npm --prefix webhook run type-check
npm --prefix webhook test
npm --prefix webhook run build
```

The native-addon build helper (`crates/scripts/copy-native.ts`) is TypeScript.
Run `npm --prefix webhook run build:tooling` before invoking its JavaScript entry
point directly; `build:rust` and `test` do this automatically. The adjacent `.js`
file is generated compatibility output; edit the `.ts` source. Only
`x402-processor.test.ts` needs the Rust toolchain (`npm --prefix webhook run build:rust`).

Karate configuration and token helpers are also authored in TypeScript. The test
image compiles them automatically. For a local Java runner, first run
`npm --prefix webhook ci` to install webhook dependencies, then run
`npm run build:karate` from the repository root to generate Karate's required `.js`
files.
Karate expects a function expression, so its compiler configuration omits a leading
strict-mode directive while retaining strict TypeScript checks. Runtime payload
validation and native-verifier fail-closed checks remain necessary.

## 🤝 Contributing

1. `bin/start` must complete without errors.
2. No raw SQL outside of `migrations/` — all schema changes go through versioned migration files.
3. Never edit a migration that has already been applied — add a new one instead.
4. Link the issue your PR closes.

**Branch naming:** `feat/<issue-number>-short-description` · `fix/<issue-number>-short-description`

* 📋 [Contributing Guide](https://github.com/safetrustcr/Frontend/issues/34)
* 🌿 [Git Guidelines](https://github.com/safetrustcr/Frontend/issues/35)

---

## 📄 License

© 2026 SafeTrust. Released under the [MIT License](https://opensource.org/license/MIT).
