# Agent Paid Services API

The paid agent verification and booking-conditions API is mounted at `/api/v1/agent-services` before the general `/api` Firebase-auth boundary. Every request requires a valid x402 payment (`0.005 USDC`, `amount: "50000"` in Stellar 7-decimal stroops).

## Endpoints

| Tool | Method | Path | Query parameters | Price |
|---|---|---|---|---|
| `verify_property_details` | `GET` | `/api/v1/agent-services/properties/:id/verification` | — | `0.005 USDC` |
| `check_booking_conditions` | `GET` | `/api/v1/agent-services/properties/:id/booking-conditions` | `check_in`, `check_out`, `guests` | `0.005 USDC` |

## Validation, Availability, and Payment Ordering

1. **Input validation (`400`)**: `:id` must be a valid UUID. For `booking-conditions`, `check_in` and `check_out` must be future `YYYY-MM-DD` dates with `check_out` after `check_in`, and `guests` must be a positive 32-bit integer. Invalid inputs fail with `400` before payment is requested.
2. **Feature flag (`503`)**: When `X402_ENABLED` is not `'true'`, both endpoints return `503 Feature Unavailable`.
3. **Property existence (`404`)**: Unknown or soft-deleted properties fail with `404 Not Found` before payment is requested.
4. **x402 Payment Challenge (`402`)**: Unpaid requests receive a v2-compliant `402 Payment Required` challenge with `amount: "50000"` (`0.005 USDC`).
5. **Settlement on success only**: Payment is only settled when the handler returns `2xx`; if the service fails, the buyer is not charged.

## `GET /api/v1/agent-services/properties/:id/verification`

Reports provable database facts about a listing without exposing host PII (such as email or phone number) and without claiming physical inspection (`verification_scope: "database_records_only"`).

Example response (`200 OK`):

```json
{
  "property_id": "11111111-1111-4111-8111-111111111111",
  "listing_active": true,
  "host_has_verified_wallet": true,
  "open_reports_count": 0,
  "capacity": 4,
  "bedrooms": 2,
  "last_updated_at": "2026-12-01T10:00:00.000Z",
  "checked_at": "2026-12-19T08:40:00.000Z",
  "verification_scope": "database_records_only"
}
```

## `GET /api/v1/agent-services/properties/:id/booking-conditions`

Reports stay availability, server-calculated total, security deposit, remaining balance, non-refundable hold and booking fees, hold duration, and the unfunded-deposit cancellation policy.

Example response (`200 OK`):

```json
{
  "property_id": "11111111-1111-4111-8111-111111111111",
  "available": true,
  "nights": 5,
  "nightly_price": "30.00",
  "total": "150.00",
  "deposit": "45.00",
  "remaining_balance": "150.00",
  "asset": "USDC",
  "fees": {
    "hold_fee": "0.01",
    "booking_fee": "0.10",
    "asset": "USDC",
    "refundable": false
  },
  "hold_duration_seconds": 600,
  "unfunded_deposit_policy": "If the escrow deposit is not funded before the hold expires, the reservation is automatically cancelled and the dates are released. Hold and booking fees are non-refundable.",
  "checked_at": "2026-12-19T08:40:00.000Z"
}
```
