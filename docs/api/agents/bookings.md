# Agent Bookings API (Issue #778)

Documentation for autonomous AI agents and API clients booking apartment stays on SafeTrust with separated x402 booking fees and Trustless Work on-chain security deposit escrows.

---

## 🎯 Architecture & Security Overview

Agent bookings on SafeTrust separate platform compensation from trustless collateral:
1. **Platform Booking Fee ($0.10 USDC)**: Paid immediately via the [x402 payment protocol](../../stellar/x402-protocol.md) directly to SafeTrust's platform fee account.
2. **Security Deposit Escrow**: Server-calculated warranty deposit held on Stellar via Trustless Work Soroban smart contracts. The deposit is **never** processed via x402.

```mermaid
sequenceDiagram
    autonumber
    actor Agent as Autonomous Agent
    participant ST as SafeTrust Backend
    participant DB as PostgreSQL
    participant TW as Trustless Work / Stellar
    participant Poller as Reconciliation Poller (Issue 03)

    Note over Agent,ST: Step 1: Booking Initialization & Hold Conversion
    Agent->>ST: POST /api/v1/bookings (Authorization + x402 $0.10)
    ST->>TW: Verify x402 payment, then settle $0.10 fee (must confirm)
    ST->>DB: Persist settlement receipt (idempotency key = hash of X-Payment)
    ST->>DB: Atomic DB Tx: Hold -> 'converted', Reservation -> 'escrow_created'
    ST->>TW: Backend deploys Trustless Work Escrow (deposit amount)
    ST->>TW: Generate unsigned fund_escrow XDR (Agent as signer)
    ST-->>Agent: 201 Created { reservation_id, contract_id, deposit, asset, unsigned_xdr }

    Note over Agent,ST: Step 2: Agent Signs & Submits
    Agent->>Agent: Agent signs fund_escrow XDR with private key
    Agent->>ST: POST /api/v1/bookings/:id/submit { signed_xdr }
    ST->>TW: Submit signed XDR via confirmation service
    ST-->>Agent: 200 OK { success: true, tx_hash, status: "escrow_created" }

    Note over Poller,DB: Step 3: Authoritative On-Chain Reconciliation
    Poller->>TW: Observe confirmed on-chain balance on Stellar
    Poller->>DB: Authoritatively transition Reservation status to 'funded'
```

---

## 🔑 Crucial Architectural Principles ("Must Explain")

### 1. Escrow Role Mapping
Trustless Work smart contracts enforce multi-party governance on the Stellar network:

| Role | Entity | Stellar Address Source | Responsibility |
|---|---|---|---|
| **Funder / Guest** (`approver` / `signer`) | Autonomous Agent | Agent's verified Stellar wallet | Signs the `fund_escrow` transaction depositing the security collateral. |
| **Receiver / Host** (`receiver` / `marker`) | Apartment Owner | Host's registered Stellar wallet | Receives released funds after completed milestone / successful stay. |
| **Platform** (`releaser` / `platformAddress`) | SafeTrust | `SAFETRUST_PLATFORM_WALLET` | Authorizes milestone release upon approved checkout or arbitrates disputes. |

### 2. Signing Responsibilities & Trust Boundary
- **Why the Backend Deploys the Escrow**: The SafeTrust backend deploys the Trustless Work Soroban smart contract and pays the initial Soroban contract deployment network fees. This ensures that the smart contract code hash, configuration parameters (platform address, receiver address, milestone definitions, asset contract ID), and immutable terms are validated and non-tamperable by the client.
- **Why the Agent Only Signs `fund_escrow`**: The agent retains complete self-custody of its Stellar wallet and USDC funds. The agent signs **only** the `fund_escrow` transaction that transfers the server-quoted deposit amount from its own account into the deployed escrow contract. The agent never signs arbitrary contract deployments or platform management calls.

### 3. Why the Deposit is NOT Paid via x402
- **x402** is an HTTP-native micropayment challenge/response standard designed for platform fees and API calls (such as the $0.10 USDC booking fee and $0.01 hold fee). x402 settles directly to the platform's revenue account.
- **Security deposits are trustless collateral**, not platform revenue. If security deposits were collected via x402, SafeTrust would act as a custodial escrow and central counterparty. Instead, deposits are locked directly inside an on-chain Soroban escrow contract on Stellar, governed by Trustless Work's multi-party milestone and dispute rules.

### 4. What Happens if the Agent Never Submits the Signed XDR
- When the reservation and escrow are generated, the reservation enters **`escrow_created`** status with an on-chain balance of `0`.
- The originating booking hold transitions to `converted`.
- If the agent crashes, abandons the flow, or never submits the signed XDR, the escrow remains unfunded (`balance: 0`), and the reservation is cancelled as soon as the converted hold's deadline passes, releasing the dates.

#### Unfunded Reservation Cleanup

Unfunded `escrow_created` reservations are cancelled automatically, freeing the dates:

- Every 30 seconds the hold expiry job runs `expireHolds`, which also cancels `escrow_created` reservations created from a hold whose `expires_at` has passed. There is **no grace delay**: an unfunded reservation is cancelled immediately when its hold expires.
- Before cancelling, the sweep verifies the escrow's **live on-chain funding state** through the same Soroban reconciler used by the reconciliation poller, not just the local `trustless_work_escrows` row. A reservation whose escrow holds funds on-chain is preserved even if the poller has not yet written `funded` to the database.
- If the live on-chain check cannot establish the state (Soroban RPC or network error, reconciler unavailable), the reservation is **preserved** on that sweep and retried on the next one. Funded deposits are therefore never cancelled or double-booked.
- The sweep never touches a reservation whose escrow is already `funded` or `completed` in the database.
- The reservation is written as `cancelled` with `cancel_reason = 'hold_expired'`; retrying the booking with the same `hold_id` then answers `409` (`code: hold_expired`) because the hold can no longer produce a booking.

### 5. Escrow Locks Only the Quoted Deposit (Not the Full Stay)
- The Trustless Work contract amount locks **strictly the security deposit** (`warranty_deposit`), as calculated by the server-side quote service.
- The stay total (`total_amount = price * nights`) is recorded on the reservation for booking settlement and display, but is not locked in this initial deposit escrow.

---

## 📡 API Endpoints

### 1. Create Booking

**`POST /api/v1/bookings`**

Converts a booking hold (or direct property dates) into a reservation, deploys the Trustless Work escrow, and generates the unsigned `fund_escrow` transaction.

#### Headers
```http
Authorization: Bearer <firebase_session_id_token>
X-Payment: <x402_base64_payment_proof>   # 0.10 USDC required
Content-Type: application/json
```

#### Request Body (Option A - Preferred: With `hold_id`)
```json
{
  "hold_id": "4b6c3e76-0f3d-4c81-8b83-a7442ebda192"
}
```

The booking is created from the hold's own stay. `property_id`, `check_in`, `check_out` and `guests` may be sent alongside `hold_id`; any of them that differs from the hold is rejected with `409` (`code: hold_terms_mismatch`) before the fee is settled.

#### Request Body (Option B - Direct without hold)
```json
{
  "property_id": "11111111-1111-4111-8111-111111111111",
  "check_in": "2026-12-15",
  "check_out": "2026-12-20",
  "guests": 2
}
```

#### Responses

**`201 Created` (or `200 OK` on idempotent retry of converted hold)**
```json
{
  "reservation_id": "84c8a29b-7341-47d3-9fa1-0fa19bf3e810",
  "contract_id": "CAATN5DTEST000000000000000000000000000000000000000000001",
  "deposit": "45.00",
  "asset": "USDC",
  "unsigned_xdr": "AAAAAgAAAAB..."
}
```

#### Payment receipt (`PAYMENT-RESPONSE`)

When the fee is settled, this endpoint and `POST /api/v1/bookings/hold` return the standard x402 v2 receipt in the `PAYMENT-RESPONSE` header, as base64 JSON. Decode it with `x402HTTPClient.getPaymentSettleResponse`:
```json
{
  "success": true,
  "transaction": "3a1f...",
  "network": "stellar:testnet",
  "payer": "GB7T..."
}
```

- **Errors after payment**: the receipt is sent as soon as the fee settles, so an error response can carry it too. It means the fee was charged: retry with the same proof instead of paying again.
- **Retries**: the user who paid can retry with the same proof. The response repeats the same transaction hash and nothing is charged.
- **No receipt**: the header is absent when nothing was charged, for example when a new proof is sent for a hold that was already converted.

Browser clients on an allowed origin can read both `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE`.

**`402 Payment Required`** (Missing or invalid x402 payment proof for the $0.10 booking fee, or settlement was not confirmed)

The booking fee must be **settled**, not merely verified, before the reservation is created. If the facilitator declines settlement the booking fails and no reservation or escrow is created:
```json
{
  "error": "Facilitator declined settlement",
  "code": "settlement_failed"
}
```

> Missing/invalid payment proof returns the standard x402 v2 challenge below (also base64-encoded in the `PAYMENT-REQUIRED` header):
```json
{
  "x402Version": 2,
  "error": "Payment Required",
  "resource": {
    "url": "https://api.safetrust.example/api/v1/bookings",
    "description": "SafeTrust x402 payment ($0.10 USDC)",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "stellar:testnet",
      "amount": "1000000",
      "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      "payTo": "GD5JPEHGGTDTK2N7OMDDCOW3DPO5KSFWACYWNYZNNOXD2UC7LQ4DHXMM",
      "maxTimeoutSeconds": 300,
      "extra": {
        "areFeesSponsored": true
      }
    }
  ]
}
```

**`409 Conflict`** (Hold not found, hold expired, not owned by caller, not active, or its stay differs from the terms sent with it)
```json
{
  "error": "Hold has expired",
  "code": "hold_expired"
}
```

**`401 Unauthorized`** (Missing or invalid session Bearer token)

---

### 2. Submit Signed Booking XDR

**`POST /api/v1/bookings/:id/submit`**

Submits the agent-signed `fund_escrow` XDR to the Stellar network via the confirmation service.

> **Important**: This endpoint submits the transaction to the network, but **never** marks the reservation as `funded`. The transition to `funded` is exclusively driven by the Issue 03 on-chain balance poller after Stellar ledger execution is verified.

#### Headers
```http
Authorization: Bearer <firebase_session_id_token>
Content-Type: application/json
```

#### Request Body
```json
{
  "signed_xdr": "AAAAAgAAAAB...[signed_by_agent_wallet]"
}
```

#### Responses

**`200 OK`**
```json
{
  "success": true,
  "reservation_id": "84c8a29b-7341-47d3-9fa1-0fa19bf3e810",
  "contract_id": "CAATN5DTEST000000000000000000000000000000000000000000001",
  "tx_hash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "status": "escrow_created"
}
```

**`400 Bad Request`** (Invalid XDR or on-ledger failure during submission)
```json
{
  "success": false,
  "error": "Transaction failed on-ledger",
  "stage": "pending_confirmation"
}
```

**`403 Forbidden`** (Authenticated user does not own this reservation)
```json
{
  "error": "Not your reservation"
}
```

**`404 Not Found`** (Reservation not found)
```json
{
  "error": "Reservation not found"
}
```

---

### 3. Fee Settlement Status

**`GET /api/v1/payments/settlements/:proof_hash`**

Returns the settlement status of an x402 fee (hold or booking) that **the caller** paid, looked up by the hex SHA-256 of the raw payment header the client sent (`PAYMENT-SIGNATURE`, or `X-Payment` for legacy clients). An agent uses it to reconcile a fee whose paid request ended ambiguously (timeout or 5xx). The server's idempotency key also hashes the amount, so it is not used here.

A fee paid by another user answers `404` exactly like an unknown hash, so one user can never read another user's payment.

#### Headers
```http
Authorization: Bearer <firebase_session_id_token>
```

#### Responses

**`200 OK`**
```json
{
  "proof_hash": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "purpose": "hold_fee",
  "status": "settled",
  "amount_usdc": "0.0100000",
  "network": "stellar:testnet",
  "tx_hash": "3a1f...",
  "hold_id": "7f9c2a10-4b1d-4c3e-9a55-1c2d3e4f5a6b",
  "reservation_id": null,
  "updated_at": "2026-12-01T10:00:00.000Z"
}
```

`status` is `pending` (settlement in flight), `settled`, or `failed`.

**`400 Bad Request`** (`proof_hash` is not a 64-character hex digest)

**`401 Unauthorized`** (Missing or invalid session Bearer token)

**`404 Not Found`** (No settlement of this proof for the caller)

Settlements recorded before migration `1796600000000_x402_settlement_owner` have no owner or proof hash and are never returned.

---

## 🔄 Idempotency Guarantees

- **Hold-to-Booking Idempotency**: If an agent retries `POST /api/v1/bookings` with the same `hold_id` (e.g., due to an HTTP client timeout), the backend detects that the hold has already been converted. It returns the existing `reservation_id`, `contract_id`, `deposit`, `asset`, and `unsigned_xdr` without deploying a second smart contract or charging a second deposit. Because the fee is only settled after this check, a converted hold is **not** charged the $0.10 booking fee again.
- **Booking Fee Settlement Idempotency**: Settlement receipts are persisted in `safetrust.x402_settlements`, keyed by a hash of the `X-Payment` header. Retrying with the same payment proof reuses the confirmed settlement (including its transaction hash) instead of settling a second time. A still-in-flight settlement for the same proof returns `409 Conflict` / `settlement_pending`.
- **Fee Attribution**: Every settlement records the user and tenant it was paid for (`user_id`, `tenant_id`, taken from the verified session), the `protocol` that produced it (`x402` or `mpp`), and, once the reservation exists, its `reservation_id`. Fees paid on public routes have no session and keep `user_id` NULL. Attribution never changes idempotency: a replay reuses the same row and never reassigns a fee that already names a user. To list what was spent for a user: `SELECT purpose, amount_usdc FROM safetrust.x402_settlements WHERE user_id = '<uid>' ORDER BY created_at`. Purposes in use are `hold_fee` and `booking_fee`; the table also accepts `property_check`, `hold` and `service` for the paid property and service routes.
- **Transaction Submission Deduplication**: Transaction submissions via `POST /api/v1/bookings/:id/submit` are recorded in `safetrust.escrow_confirmation_retries` with a unique constraint on `(tx_hash, escrow_action)`. Re-submitting the same signed XDR produces zero duplicate on-chain executions.


## Booking origin metadata

Holds and reservations record the authenticated origin in the database:

- `created_via` is `agent` for a verified agent session, including one opened by [wallet sign-in](../../architecture/wallets-api.md#4-wallet-sign-in-for-agents), and `web` for a regular user session. Rows created before this field existed are `web`.
- `agent_wallet` stores the wallet from the verified agent session token. It is `NULL` for web sessions.
- These values are derived exclusively from verified authentication context. Client-supplied `created_via` or `agent_wallet` body fields are ignored.
- When an active hold is converted, its origin metadata is copied to the reservation so the original creator remains auditable.
