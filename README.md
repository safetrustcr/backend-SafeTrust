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

> 💡 On Windows, run `bin/start` in WSL (Ubuntu) or Git Bash.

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
bin/start safetrust hotel_industry   # both tenants
bin/start safetrust                  # one tenant
bin/start --reset safetrust          # wipe volumes and start fresh
bin/start --restart safetrust        # recreate containers, keep data
bin/start --verbose safetrust        # print full metadata logs
```

`bin/start` starts the containers and waits for Hasura. For each tenant, it then
applies migrations, deploys metadata and loads seeds. It finishes with health
checks and a `DEPLOYMENT SUMMARY`. It's safe to rerun.
Logs are written to `tests/results/bin-start/<run-id>/`.

| Service | URL |
| --- | --- |
| Hasura GraphQL | http://localhost:8080 |
| Webhook | http://localhost:3000 (`/health/live`, `/health/ready`) |

Troubleshooting: [bin/start guide](docs/infra/bin-start.md).

---

## 🧪 Tests

```bash
bin/test                            # Karate API tests in Docker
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

---

## Safetrust Tenant ER diagram

```mermaid
erDiagram
  users {
    col id PK
    col email
    col first_name
    col last_name
    col last_seen
  }
  roles {
    col id PK
    col name
  }
  user_roles {
    col user_id FK
    col role_id FK
  }
  user_wallets {
    col id PK
    col user_id FK
    col wallet_address
    col is_primary
  }
  wallet_challenges {
    col user_id FK
  }
  apartments {
    col id PK
    col owner_id FK
    col name
    col price
    col warranty_deposit
    col is_available
    col deleted_at
  }
  apartment_images {
    col id PK
    col apartment_id FK
    col image_url
  }
  listing_reports {
    col apartment_id FK
    col reporter_id FK
  }
  bid_requests {
    col id PK
    col apartment_id FK
    col bidder_id FK
    col current_status
    col proposed_price
  }
  bid_status_histories {
    col id PK
    col bid_request_id FK
    col changed_by FK
    col status
  }
  booking_holds {
    col id PK
    col apartment_id FK
    col user_id FK
    col status
    col quote_total
    col expires_at
  }
  reservations {
    col id PK
    col apartment_id FK
    col guest_id FK
    col escrow_id FK
    col booking_hold_id FK
    col cancelled_by FK
    col status
    col total_amount
    col tenant_id
  }
  trustless_work_escrows {
    col id PK
    col apartment_id FK
    col contract_id
    col engagement_id
    col status
    col amount
    col balance
    col tenant_id
  }
  escrow_milestones {
    col id PK
    col escrow_id FK
    col milestone_id
    col status
    col amount
  }
  escrow_transactions {
    col id PK
    col escrow_id FK
    col kind
    col tx_hash
    col status
  }
  escrow_claims {
    col id PK
    col escrow_id FK
    col reservation_id FK
    col author_id FK
    col status
  }
  escrow_verification_events {
    col escrow_id FK
    col reservation_id FK
  }
  x402_settlements {
    col hold_id FK
    col reservation_id FK
  }
  conversations {
    col id PK
    col apartment_id FK
    col guest_id FK
    col host_id FK
    col escrow_id FK
    col status
    col tenant_id
  }
  messages {
    col id PK
    col conversation_id FK
    col sender_id FK
    col body
    col is_automated
    col tenant_id
  }
  chat_participants {
    col conversation_id
    col user_id
    col participant_role
  }
  pricing_rules {
    col id PK
    col rule_name
    col token
    col is_active
  }
  pricing_overrides {
    col id PK
    col base_rule_id FK
    col override_name
    col is_active
  }
  pricing_override_users {
    col override_id FK
    col user_id FK
  }
 
  users ||--o{ user_roles : has
  roles ||--o{ user_roles : grants
  users ||--o{ user_wallets : owns
  users ||--o{ wallet_challenges : requests
  users ||--o{ apartments : owner_id
  apartments ||--o{ apartment_images : has
  apartments ||--o{ listing_reports : reported_in
  users ||--o{ listing_reports : reporter_id
  apartments ||--o{ bid_requests : receives
  users ||--o{ bid_requests : bidder_id
  bid_requests ||--o{ bid_status_histories : tracks
  users ||--o{ bid_status_histories : changed_by
  apartments ||--o{ booking_holds : held_on
  users ||--o{ booking_holds : user_id
  booking_holds ||--o| reservations : converts_to
  apartments ||--o{ reservations : booked_in
  users ||--o{ reservations : guest_id
  users |o--o{ reservations : cancelled_by
  apartments ||--o{ trustless_work_escrows : secures
  trustless_work_escrows |o--o{ reservations : escrow_id
  trustless_work_escrows ||--o{ escrow_milestones : has
  trustless_work_escrows ||--o{ escrow_transactions : has
  trustless_work_escrows ||--o{ escrow_claims : has
  reservations ||--o{ escrow_claims : about
  users ||--o{ escrow_claims : author_id
  trustless_work_escrows ||--o{ escrow_verification_events : verified_by
  reservations ||--o{ escrow_verification_events : verified_by
  booking_holds ||--o{ x402_settlements : paid_by
  reservations ||--o{ x402_settlements : settles
  apartments ||--o{ conversations : about
  trustless_work_escrows |o--o{ conversations : linked_to
  users ||--o{ conversations : guest_id
  users ||--o{ conversations : host_id
  conversations ||--o{ messages : contains
  users ||--o{ messages : sender_id
  conversations ||..o{ chat_participants : manual_relationship
  pricing_rules ||--o{ pricing_overrides : base_rule_id
  pricing_overrides ||--o{ pricing_override_users : applies_to
  users ||--o{ pricing_override_users : user_id
```
---

## hotel_industry tenant ER diagram

```mermaid
erDiagram
  users {
    col id PK
    col firebase_uid
    col email
    col first_name
    col last_name
    col phone_number
  }
  users_wallets {
    col user_id FK
  }
  hotels {
    col id PK
    col created_by_user_id FK
    col name
    col city
    col country_code
    col coordinates
  }
  hotel_members {
    col hotel_id PK
    col user_id PK
    col role
  }
  hotel_images {
    col id PK
    col hotel_id FK
    col image_url
    col position
  }
  room_types {
    col id PK
    col name
    col description
  }
  rooms {
    col id PK
    col hotel_id FK
    col room_type_id FK
    col room_number
    col price_night
    col is_active
  }
  room_images {
    col id PK
    col room_id FK
    col image_url
  }
  pricing_rules {
    col id PK
    col hotel_id FK
    col room_type_id FK
    col rule_type
    col base_amount
    col is_active
  }
  reservations {
    col id PK
    col room_id FK
    col guest_user_id FK
    col check_in
    col check_out
    col reservation_status
    col total_amount
  }
  escrow_transactions {
    col id PK
    col reservation_id FK
    col contract_id
    col escrow_status
    col type
  }
  escrow_transaction_users {
    col escrow_transaction_id FK
    col user_id FK
  }
  conversations {
    col id PK
    col reservation_id FK
    col escrow_transaction_id FK
    col guest_id FK
    col host_id FK
    col status
  }
  messages {
    col id PK
    col conversation_id FK
    col sender_id FK
    col forwarded_from_id FK
    col body
    col is_automated
  }
 
  users ||--o{ users_wallets : owns
  users ||--o{ hotels : created_by_user_id
  hotels ||--o{ hotel_members : staffed_by
  users ||--o{ hotel_members : member_of
  hotels ||--o{ hotel_images : has
  hotels ||--o{ rooms : has
  hotels ||--o{ pricing_rules : prices
  room_types ||--o{ rooms : classifies
  room_types ||--o{ pricing_rules : priced_by
  rooms ||--o{ room_images : has
  rooms ||--o{ reservations : booked_in
  users ||--o{ reservations : guest_user_id
  reservations ||--o{ escrow_transactions : secured_by
  escrow_transactions ||--o{ escrow_transaction_users : parties
  users ||--o{ escrow_transaction_users : party
  reservations ||--o{ conversations : discussed_in
  escrow_transactions |o--o{ conversations : linked_to
  users ||--o{ conversations : guest_id
  users ||--o{ conversations : host_id
  conversations ||--o{ messages : contains
  users ||--o{ messages : sender_id
  messages |o--o{ messages : forwarded_from
```

## 🤝 Contributing

- `bin/start` must finish without errors.
- Schema changes go in a new migration. Never edit a migration that has already been applied.
- Name branches `feat/<issue>-short-description` or `fix/<issue>-short-description`, and link the issue in your PR.

See the [Contributing Guide](CONTRIBUTORS_GUIDELINE.md) and the [Git Guidelines](GIT_GUIDELINE.md).

## 📄 License

© 2026 SafeTrust. [MIT License](https://opensource.org/license/MIT).
