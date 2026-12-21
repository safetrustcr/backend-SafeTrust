# hotel_industry entity relationship diagram

The `hotel_industry` tenant supports hotel room reservations with escrow.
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
  users ||--o{ users_wallets : "user_id"

  users |o--o{ hotels : "created_by_user_id"
  hotels ||--o{ hotel_members : "hotel_id"
  users ||--o{ hotel_members : "user_id"
  hotels ||--o{ hotel_images : "hotel_id"
  hotels ||--o{ rooms : "hotel_id"
  room_types ||--o{ rooms : "room_type_id"
  rooms ||--o{ room_images : "room_id"
  hotels ||--o{ pricing_rules : "hotel_id"
  room_types |o--o{ pricing_rules : "room_type_id"

  rooms |o--o{ reservations : "room_id"
  users ||--o{ reservations : "guest_user_id"
  reservations ||--o{ escrow_transactions : "reservation_id"
  escrow_transactions ||--o{ escrow_transaction_users : "escrow_transaction_id"
  users ||--o{ escrow_transaction_users : "user_id"

  reservations ||--o{ conversations : "reservation_id"
  users ||--o{ conversations : "guest_id"
  users ||--o{ conversations : "host_id"
  escrow_transactions |o--o{ conversations : "escrow_transaction_id"
  conversations ||--o{ messages : "conversation_id"
  users ||--o{ messages : "sender_id"
  messages |o--o{ messages : "forwarded_from_id"

  users {
    uuid id PK
    text firebase_uid UK
    varchar email UK
    varchar first_name
    varchar last_name
  }
  users_wallets {
    uuid id PK
    uuid user_id FK
    varchar wallet_address UK
    varchar chain_type
    boolean is_primary
  }
  hotels {
    uuid id PK
    uuid created_by_user_id FK
    text name
    text city
    char country_code
    geometry coordinates
  }
  hotel_members {
    uuid hotel_id PK, FK
    uuid user_id PK, FK
    text role
  }
  hotel_images {
    uuid id PK
    uuid hotel_id FK
    text image_url
    int position
  }
  room_types {
    uuid id PK
    varchar name UK
    text description
  }
  rooms {
    uuid id PK
    uuid hotel_id FK
    uuid room_type_id FK
    varchar room_number
    numeric price_night
    int capacity
    boolean is_active
  }
  room_images {
    uuid id PK
    uuid room_id FK
    text image_url
  }
  pricing_rules {
    uuid id PK
    uuid hotel_id FK
    uuid room_type_id FK
    varchar rule_name
    varchar rule_type
    numeric base_amount
    boolean is_active
  }
  reservations {
    uuid id PK
    uuid room_id FK
    uuid guest_user_id FK
    timestamptz check_in
    timestamptz check_out
    varchar reservation_status
    numeric total_amount
  }
  escrow_transactions {
    uuid id PK
    uuid reservation_id FK
    text contract_id UK
    varchar escrow_status
    text type
  }
  escrow_transaction_users {
    uuid id PK
    uuid escrow_transaction_id FK
    uuid user_id FK
    varchar role
    boolean is_primary
  }
  conversations {
    uuid id PK
    uuid reservation_id FK
    uuid guest_id FK
    uuid host_id FK
    uuid escrow_transaction_id FK
    varchar status
    timestamptz last_message_at
  }
  messages {
    uuid id PK
    uuid conversation_id FK
    uuid sender_id FK
    uuid forwarded_from_id FK
    text body
    boolean is_automated
    timestamptz read_at
  }
```

## Objects without foreign keys

These objects are not included in the diagram:

- Function result types: `find_nearby_hotels_result`, `get_top_rooms_by_reservations_result`

## Cross-record integrity rules

See [schema normalization and cross-record integrity](../architecture/safetrust-normalization.md)
for how these rules are enforced.

- A conversation's guest is the guest of its reservation.
- A conversation's escrow transaction belongs to its reservation.
- A forwarded message comes from the same conversation.
