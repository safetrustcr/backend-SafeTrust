# safetrust entity relationship diagram

The `safetrust` tenant supports apartment rentals with peer-to-peer escrow.
It has its own database; no foreign key crosses between tenants. See
[Multi-Tenant Architecture](../architecture/multi-tenant.md) for the isolation model.

This diagram reflects the migrations on `main` as of December 15, 2026.

## How to read the diagram

- Each line is one foreign key, labelled with its column.
- `||` next to the parent means the link is required. `|o` means it is optional.
- `o{` next to the child means many rows. `o|` means at most one.
- `PK` is a primary key, `FK` a foreign key, and `UK` a unique column.
- Every primary and foreign key column is shown. Other columns are a selection.

## Diagram

```mermaid
erDiagram
  users ||--o{ user_roles : "user_id"
  roles ||--o{ user_roles : "role_id"
  users ||--o{ user_wallets : "user_id"
  users ||--o{ wallet_challenges : "user_id"

  users ||--o{ apartments : "owner_id"
  apartments ||--o{ apartment_images : "apartment_id"
  apartments ||--o{ listing_reports : "apartment_id"
  users ||--o{ listing_reports : "reporter_id"
  apartments ||--o{ bid_requests : "apartment_id"
  users ||--o{ bid_requests : "bidder_id"
  bid_requests ||--o{ bid_status_histories : "bid_request_id"
  users |o--o{ bid_status_histories : "changed_by"

  apartments ||--o{ booking_holds : "apartment_id"
  users ||--o{ booking_holds : "user_id"
  apartments ||--o{ reservations : "apartment_id"
  users ||--o{ reservations : "guest_id"
  users |o--o{ reservations : "cancelled_by"
  booking_holds |o--o| reservations : "booking_hold_id"
  trustless_work_escrows |o--o| reservations : "escrow_id"
  booking_holds |o--o{ x402_settlements : "hold_id"
  reservations |o--o{ x402_settlements : "reservation_id"

  apartments |o--o{ trustless_work_escrows : "apartment_id"
  trustless_work_escrows ||--o{ escrow_milestones : "escrow_id"
  trustless_work_escrows ||--o{ escrow_transactions : "escrow_id"
  trustless_work_escrows ||--o{ escrow_claims : "escrow_id"
  reservations |o--o{ escrow_claims : "reservation_id"
  users ||--o{ escrow_claims : "author_id"
  trustless_work_escrows |o--o{ escrow_verification_events : "escrow_id"
  reservations |o--o{ escrow_verification_events : "reservation_id"

  apartments ||--o{ conversations : "apartment_id"
  users ||--o{ conversations : "guest_id"
  users ||--o{ conversations : "host_id"
  trustless_work_escrows |o--o{ conversations : "escrow_id"
  conversations ||--o{ messages : "conversation_id"
  users ||--o{ messages : "sender_id"

  pricing_rules |o--o{ pricing_overrides : "base_rule_id"
  pricing_overrides ||--o{ pricing_override_users : "override_id"
  users ||--o{ pricing_override_users : "user_id"

  users {
    text id PK
    text firebase_uid UK
    text email UK
    text first_name
    text last_name
  }
  roles {
    int id PK
    text name UK
  }
  user_roles {
    uuid id PK
    text user_id FK
    int role_id FK
  }
  user_wallets {
    uuid id PK
    text user_id FK
    text wallet_address UK
    text chain_type
    boolean is_primary
  }
  wallet_challenges {
    text challenge_id PK
    text user_id FK
    text wallet_address
    timestamptz expires_at
  }
  wallet_session_challenges {
    uuid challenge_id PK
    text wallet_address
    timestamptz expires_at
  }
  apartments {
    uuid id PK
    text owner_id FK
    text name
    numeric price
    numeric warranty_deposit
    boolean is_available
    timestamptz deleted_at
  }
  apartment_images {
    uuid id PK
    uuid apartment_id FK
    text image_url
  }
  listing_reports {
    uuid id PK
    uuid apartment_id FK
    text reporter_id FK
    varchar category
    varchar status
  }
  bid_requests {
    uuid id PK
    uuid apartment_id FK
    text bidder_id FK
    text current_status
    numeric proposed_price
    timestamptz desired_move_in
  }
  bid_status_histories {
    uuid id PK
    uuid bid_request_id FK
    text changed_by FK
    text status
    timestamptz created_at
  }
  booking_holds {
    uuid id PK
    uuid apartment_id FK
    text user_id FK
    timestamptz check_in
    timestamptz check_out
    varchar status
    numeric quote_total
    timestamptz expires_at
  }
  reservations {
    uuid id PK
    uuid apartment_id FK
    text guest_id FK
    uuid escrow_id FK, UK
    uuid booking_hold_id FK, UK
    text cancelled_by FK
    timestamptz check_in_date
    timestamptz check_out_date
    numeric total_amount
    varchar status
  }
  x402_settlements {
    uuid id PK
    uuid hold_id FK
    uuid reservation_id FK
    varchar idempotency_key UK
    numeric amount_usdc
    varchar status
  }
  trustless_work_escrows {
    uuid id PK
    uuid apartment_id FK
    varchar contract_id UK
    varchar escrow_type
    varchar status
    numeric amount
    numeric balance
  }
  escrow_milestones {
    uuid id PK
    uuid escrow_id FK
    varchar milestone_id
    numeric amount
    varchar status
  }
  escrow_transactions {
    uuid id PK
    uuid escrow_id FK
    text engagement_id UK
    text kind
    numeric amount
    text status
    varchar tx_hash
  }
  escrow_claims {
    uuid id PK
    uuid escrow_id FK
    uuid reservation_id FK
    text author_id FK
    text body
    varchar status
  }
  escrow_verification_events {
    uuid id PK
    uuid escrow_id FK
    uuid reservation_id FK
    varchar result
    timestamptz checked_at
  }
  conversations {
    uuid id PK
    uuid apartment_id FK
    text guest_id FK
    text host_id FK
    uuid escrow_id FK
    varchar status
    timestamptz last_message_at
  }
  messages {
    uuid id PK
    uuid conversation_id FK
    text sender_id FK
    text body
    boolean is_automated
    timestamptz read_at
  }
  pricing_rules {
    uuid id PK
    varchar rule_name
    varchar rule_type
    varchar token
    boolean is_active
  }
  pricing_overrides {
    uuid id PK
    uuid base_rule_id FK
    varchar override_name UK
    numeric override_percentage
    boolean is_active
  }
  pricing_override_users {
    uuid override_id PK, FK
    text user_id PK, FK
  }
```

## Objects without foreign keys

These objects are not included in the diagram:

- Tables: `user_roles_audit`, `trustless_work_webhook_events`, `escrow_confirmation_retries`, `reconciliation_runs`
- Views: `chat_participants`, `sync_health_summary`
- Function result types: `escrow_analytics_by_day`, `escrow_status_summary`

## Cross-record integrity rules

See [schema normalization and cross-record integrity](../architecture/safetrust-normalization.md)
for how these rules are enforced.

- A reservation made from a booking hold has the same apartment as the hold, and its guest is the person who placed it.
- An x402 settlement linked to both a hold and a reservation must name the reservation made from that hold.
- An escrow linked to a reservation must match its apartment and guest, when the escrow records them.
