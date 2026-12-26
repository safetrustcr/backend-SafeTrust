<div align="center">
  <img src="docs/img/safetrust-logo.png" alt="SafeTrust logo" width="120" />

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

Backend for **SafeTrust**, a P2P escrow platform for rentals on Stellar:
Hasura GraphQL, a multi-tenant PostgreSQL database (`safetrust` and
`hotel_industry`), and a Node/Express webhook service for Firebase auth sync
and escrow events.

## 📖 Contents

- [🚀 Quick Start](#-quick-start)
- [🧪 Tests](#-tests)
- [🏗️ Metadata Architecture](#️-metadata-architecture)
- [🔐 Auth and Permissions](#-auth-and-permissions)
- [🛠️ Manual Commands (optional)](#️-manual-commands-optional)
- [📚 Documentation](#-documentation)
- [🤝 Contributing](#-contributing)

---

## 🚀 Quick Start

### 1. Prerequisites

- Docker with Compose v2
- Hasura CLI 2.x
- Bash 4.3+, `curl`, `jq`, `yq`
- Node.js 24+ (only for webhook development)

> 💡 On Windows, run the plain `bin/` scripts in WSL (Ubuntu) or Git Bash.

### 2. Configure `.env`

```bash
cp .env.example .env
```

Set these required values. They have no defaults, so `bin/start` stops if one is missing:

```dotenv
POSTGRES_PASSWORD=
HASURA_DB_PASSWORD=
HASURA_METADATA_DB_PASSWORD=
WEBHOOK_DB_PASSWORD=
HASURA_ADMIN_SECRET=
HASURA_EVENT_SECRET=
```

- Use URL-safe passwords, because they end up in connection URLs.
- Never commit real secrets. In CI and production, inject them from a secret
  manager. See [Secrets](docs/infra/bin-start.md#secrets).
- With `NODE_ENV=production`, the webhook also needs `FIREBASE_PROJECT_ID`,
  `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`.

### 3. Start

```bash
bin/start safetrust hotel_industry                         # both tenants
bin/start safetrust                                        # one tenant
bin/start --reset safetrust                                # wipe volumes and start fresh
bin/start --restart safetrust                              # recreate containers, keep data
bin/start --verbose safetrust                              # print full metadata logs
```

`bin/start` starts the containers and waits for Hasura. For each tenant, it then
applies migrations and deploys table/function metadata; once all tenants are
tracked, it applies the global GraphQL query collection and allowlist before
loading seeds. It finishes with health checks and a `DEPLOYMENT SUMMARY`. It's
safe to rerun.
Logs are written to `tests/results/bin-start/<run-id>/`.

| Service | URL |
| --- | --- |
| Hasura GraphQL proxy | http://localhost:8080 |
| Webhook | http://localhost:3000 (`/health/live`, `/health/ready`) |

Troubleshooting: [bin/start guide](docs/infra/bin-start.md). For Hasura API
limits and the enforced Community Edition controls, see
[Hasura GraphQL request protection](docs/infra/hasura-graphql-protection.md).

---

## 🧪 Tests

```bash
bin/test                            # Karate API tests in Docker
node --test scripts/check-docs.test.mts
node scripts/check-docs.mts          # Verify the docs index and relative links
npm --prefix webhook ci
npm --prefix webhook run type-check
npm --prefix webhook test
npm --prefix webhook run build
```

- `bin/test` runs against an isolated, freshly seeded test database.
- Karate reports are written to `tests/results/karate-summary.html`.
- To add a test, create a `.feature` file in `tests/karate/features/`.

---

## 🏗️ Metadata Architecture

```text
metadata/
├── base/                ← shared config for all tenants
├── tenants/
│   ├── safetrust/       ← apartments, escrows, users, wallets
│   └── hotel_industry/  ← hotels, rooms, reservations, escrow_transactions
├── build/               ← generated: base + tenant, ready to deploy
└── setup-tenant.sh      ← build + deploy one tenant
```

---

## 🔐 Auth and Permissions

Roles are `guest`, `host` and `admin`. Guest and host can only see their own
rows, matched with `X-Hasura-User-Id`. The full per-role rules are in
[SafeTrust permissions](docs/architecture/safetrust-permissions.md).

Hasura verifies Firebase ID tokens. Only
[`claims.ts`](webhook/src/services/claims.ts) writes the roles into the
`https://hasura.io/jwt/claims` namespace of those tokens. Roles reach a user's
token in three steps:

1. **Sign-in:** `POST /api/auth/sync-user` syncs the user's claims. If the
   response has `claimsUpdated: true`, the client calls `getIdToken(true)`.
2. **Role change:** an insert or delete on `safetrust.user_roles` fires the
   `on_user_roles_changed` event. The event goes to `/webhooks/sync-claims`,
   signed with `HASURA_EVENT_SECRET`.
3. **Requests:** a token keeps its old roles until the client refreshes it.

> ⚠️ Don't test permissions with the admin secret. Use a real host user and a
> real guest user after refreshing their tokens.

---

## 🛠️ Manual Commands (optional)

`bin/start` already runs all of these. Use them only to run one step for one
tenant, with `HASURA_ADMIN_SECRET` exported. Replace `safetrust` with
`hotel_industry` for the other tenant.

```bash
# Metadata
cd metadata && ./setup-tenant.sh safetrust --endpoint http://localhost:8080 && cd ..

# Migrations (add --version <timestamp> --type up for a single one)
hasura migrate apply --database-name safetrust \
  --endpoint http://localhost:8080 --admin-secret "$HASURA_ADMIN_SECRET"

# Seeds (bin/start is preferred: it applies them transactionally)
hasura seed apply --database-name safetrust \
  --endpoint http://localhost:8080 --admin-secret "$HASURA_ADMIN_SECRET"
```

### Rollback migrations

```bash
hasura migrate apply --database-name safetrust --down all \
  --endpoint http://localhost:8080 --admin-secret "$HASURA_ADMIN_SECRET"
```

---

## 📚 Documentation

In-depth guides, covering architecture, escrow lifecycle, APIs, analytics and backups, are in
[`docs/`](docs/README.md).

The x402 payment packages and how they connect are documented in
[`x402/README.md`](x402/README.md).

---

## 🤝 Contributing

- `bin/start` must finish without errors.
- Schema changes go in a new migration. Never edit a migration that has already been applied.
- Name branches `feat/<issue>-short-description` or `fix/<issue>-short-description`, and link the issue in your PR.

See the [Contributing Guide](CONTRIBUTORS_GUIDELINE.md) and the [Git Guidelines](GIT_GUIDELINE.md).

## 📄 License

© 2026 SafeTrust. [MIT License](https://opensource.org/license/MIT).
