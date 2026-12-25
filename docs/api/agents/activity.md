# Agent Activity API

`GET /api/v1/agent/activity` returns the authenticated user's agent wallet, recent
paid calls, session spending, and pending deposit approvals. It requires a Firebase
**user** session; wallet-only agent sessions receive `403 Forbidden`.

## Request

```http
GET /api/v1/agent/activity?limit=50&cursor=<next_cursor>&status=settled
Authorization: Bearer <user-session-token>
```

All parameters are optional:

- `limit`: number of payments to return (default `50`, maximum `100`).
- `cursor`: opaque `next_cursor` returned by the previous page. Payments are
  ordered newest first, with a stable keyset cursor.
- `status`: filter payments by `settled`, `pending`, `failed`, or `released`.

## Response

```json
{
  "wallet": {
    "address": "G...",
    "network": "stellar:testnet"
  },
  "budget": {
    "spent": "0.1200000",
    "limit": "0.1500000",
    "currency": "USDC",
    "window": "last_session"
  },
  "payments": [
    {
      "id": "uuid",
      "kind": "booking_fee",
      "protocol": "x402",
      "amount": "0.1000000",
      "status": "settled",
      "tx_hash": "abc...",
      "apartment_name": "Villa Arenal Vista",
      "reservation_id": "uuid",
      "created_at": "2026-12-20T12:00:00.000Z"
    }
  ],
  "approvals": [],
  "next_cursor": null
}
```

`wallet` is `null` until an agent-created hold/reservation or a linked Stellar
wallet is available. Payment rows are scoped to both the authenticated user and
tenant. x402 `kind` comes from the settlement purpose; MPP uses its recorded
purpose when available, otherwise its service name. A hold fee whose hold is
`released` or `expired` is displayed with status `released`. Amounts are decimal
strings with seven USDC decimal places. Pending approvals use the response shape
from the agent deposit approval API.

## Spending window

An agent session is the newest contiguous cluster of payment activity. It starts
at the oldest payment in that cluster and ends when there has been a gap of more
than two hours between payments. `budget.spent` sums the amounts of all payments
other than failed ones since that start time, including payments across x402 and
MPP. If there is no payment activity, `spent` is `"0.0000000"`. The budget limit
is the user's `session_budget`, or the configured default of `"0.1500000"` USDC.

The endpoint reads the wallet, budget, payments, and approvals with one
user- and tenant-scoped database query.
