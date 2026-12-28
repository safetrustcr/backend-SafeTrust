# 📚 SafeTrust Backend Documentation

Reference documentation for the **SafeTrust** backend — Hasura GraphQL, PostgreSQL, the multi-tenant engine, smart contract escrow lifecycle, and operational tooling.

> **Documentation rule:** Pages under `docs/` describe the code as it is today. History lives in git, PRs, and [`history/`](#history). Any PR that changes behavior must update the corresponding page in the same PR.

For setup and day-to-day commands, start with the [root README](../README.md).

---

## 📖 Quick Links & Index

### 🏗️ Architecture
| Document | Description |
|---|---|
| [Architecture Overview](architecture/overview.md) | System layers, unsigned XDR signing, and indexer reconciliation |
| [Multi-Tenant Architecture](architecture/multi-tenant.md) | Two-tenant isolation model (`safetrust` and `hotel_industry`), schema routing, and RBAC rules |
| [SafeTrust ER Diagram](database/safetrust-er-diagram.md) | Apartment rental tables, foreign keys, and cross-record integrity rules |
| [Hotel Industry ER Diagram](database/hotel-industry-er-diagram.md) | Hotel reservation tables, foreign keys, and cross-record integrity rules |
| [Safetrust Permissions](architecture/safetrust-permissions.md) | Role-scoped Hasura permissions (`guest`, `host`, `admin`) across `safetrust` tables and actions |
| [SafeTrust Schema Normalization](architecture/safetrust-normalization.md) | Canonical ownership for users, apartments, pricing overrides, and bid request facts |
| [Escrow Claims API](architecture/escrow-claims-api.md) | Request and response contract, error codes, idempotency and rate limit for claims on released escrows |
| [Reservations API](architecture/reservations-api.md) | Lifecycle, allowed actions computation, read endpoints, and safe cancellation protocol |
| [Agent Deposit Approvals](architecture/agent-deposit-approvals.md) | Guest approval before an agent submits a deposit, one-shot claims, expiry, and the signing-key limitation |
| [Wallet Registry API](architecture/wallets-api.md) | Verified wallet management lifecycle (list, unlink, and atomic set-primary endpoints) |
| [Agent Property Discovery API](api/agents/discovery.md) | Session-or-x402 property search, date availability, and exact-string booking quotes |
| [Hotel Conversation Notifications](architecture/hotel-conversation-notifications.md) | In-process lifecycle notifications, time budget, and idempotent conversation creation |
| [Webhook API Security](architecture/api-security.md) | Firebase revocation, route roles, rate limits, proxy trust, public routes, and request-body limits |
| [Error Handling, Logging and CORS](architecture/error-handling-and-logging.md) | Typed `AppError` mapping, sanitized 5xx bodies, structured logs with `requestId`, and the CORS origin policy |

### 🔐 Stellar & Escrow Flows
| Document | Description |
|---|---|
| [Escrow Lifecycle](stellar/escrow-lifecycle.md) | Full TrustlessWork Stellar smart contract state machine, retry mechanics, and fund, approve, release, and dispute/resolve flows |
| [Escrow State Source & Reconciliation](stellar/reconciliation.md) | Polling architecture, Trustless Work V1 indexer endpoint, status derivation, field mapping, and the boundary for a future on-chain check |
| [x402 Protocol](stellar/x402-protocol.md) | Agentic payments on Stellar using Soroban authorization entries and USDC SEP-41 |
| [MPP Session](stellar/mpp-session.md) | Testnet one-way payment channels: channel registration, off-chain vouchers, and retry-safe closing |
| [Live Testnet Booking Scenario](stellar/testnet-scenario.md) | Wallet setup, Circle testnet USDC, the La Fortuna seed, and the agent's end-to-end booking run on Stellar testnet |

### 🤖 Agents & API Clients
| Document | Description |
|---|---|
| [Agent Bookings API](api/agents/bookings.md) | x402 booking-fee settlement, Trustless Work deposit escrows, unsigned XDR signing, and idempotency for agent bookings |
| [Agent Activity API](api/agents/activity.md) | User-only view of agent wallet, payments, session spending, and pending approvals |
| [Agent Paid Services API](api/agents/agent-services.md) | Paid x402 property-details verification and booking-conditions endpoints (`0.005 USDC` each) |

### 📊 Analytics
| Document | Description |
|---|---|
| [Analytics Console Runbook](analytics/console-runbook.md) | Hasura Console verification queries, role checks, and Karate test procedures for analytics functions |
| [Analytics Metric Dictionary](analytics/metrics.md) | Definitions, currency/UTC conventions, and dashboard labels for all analytics fields |

### 🚀 Infrastructure & Tooling
| Document | Description |
|---|---|
| [Backups](infra/backups.md) | PostgreSQL backup scope, retention, encryption, and restore guidance |
| [bin/start Guide](infra/bin-start.md) | Container startup orchestration, database health checks, tenant initialization, and global allowlist deployment |
| [Hasura GraphQL Request Protection](infra/hasura-graphql-protection.md) | Community Edition limit support, allowlist, Nginx request limits, and local verification steps |
| [Backup and Restore Guide](infra/backups.md) | Encrypted database backups, retention, restore verification, and recovery procedures |

### 🕰️ History
<a id="history"></a>
| Document | Description |
|---|---|
| [Investigation: Missing `users` GraphQL Operations (#666)](history/hasura-users-schema-666.md) | *(Historical)* Root-cause investigation and live-deployment runbook for restoring `users` root fields after schema migration |
| [SafeTrust Schema Migration Architecture](history/safetrust-schema-migration.md) | *(Historical)* Completed one-time migration architecture, deployment sequence, and rollback procedures for moving `public` to `safetrust` |
| [Rust Crates in SafeTrust](history/rust-crates.md) | *(Historical)* The TypeScript and official `@x402` packages that replaced every Rust crate |
| [Crate Boundaries](history/crate-boundaries.md) | *(Historical)* The former x402 eligibility gate and the record of each crate removal |

---

## 🛠️ Related Reading in the Root README

- [🏗️ Metadata Architecture](../README.md#️-metadata-architecture) — how `metadata/base` and `metadata/tenants/*` are merged and deployed
- [🛠️ Manual Commands](../README.md#️-manual-commands-optional) — per-tenant migration, metadata, and seed commands
- [Rollback migrations](../README.md#rollback-migrations) — rolling back a tenant's migrations with `hasura migrate apply --type down`

---

## 🤝 Contributing to the Docs

Documentation changes follow the same conventions as code changes — see [CONTRIBUTORS_GUIDELINE.md](../CONTRIBUTORS_GUIDELINE.md) and [GIT_GUIDELINE.md](../GIT_GUIDELINE.md). Use a `docs/` branch prefix and a `docs:` commit type.

Diagrams are written as [Mermaid](https://mermaid.js.org) fenced code blocks so they render on GitHub without a build step. Two house rules keep them portable across GitHub, GitBook, and standalone Mermaid renderers:

- At most **2** `\n` or `<br/>` line breaks per node label
- No subgraph nested more than **1** level deep
