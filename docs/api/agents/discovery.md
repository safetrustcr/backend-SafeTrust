# Agent Property Discovery API

The read-only property discovery API is mounted at `/api/v1/properties` before the general `/api` Firebase-auth boundary.

## Endpoints

| Method | Path | Query parameters |
|---|---|---|
| `GET` | `/api/v1/properties/search` | `check_in`, `check_out`, `guests`, `location`, `min_bedrooms`, `min_price`, `max_price`, `max_total_price`, `property_type`, `pet_friendly`, `page`, `limit` |
| `GET` | `/api/v1/properties/:id/availability` | `check_in`, `check_out`, `guests` |

Dates use `YYYY-MM-DD` and must be future dates with check-out after check-in. `guests` must be a positive 32-bit integer; search `min_bedrooms` must also fit the positive 32-bit integer range, and `limit` is capped at 50. Invalid query parameters or property IDs return `400` before authentication or payment is attempted.

## Session and payment

A request with a valid Firebase bearer token is free. A caller with no authorization header receives an x402 `402 Payment Required` challenge for `0.001 USDC`; the request continues only after the current Stellar x402 payment middleware validates the `x-payment` header. An invalid, expired, or malformed bearer token returns `401` and never falls through to payment, even if an `x-payment` header is present.

The anonymous payment path requires `X402_ENABLED=true` and a configured platform wallet; otherwise it returns `503`.

## Bazaar discovery metadata

On Stellar testnet, anonymous `402` challenges for `GET /api/v1/properties/search` and `GET /api/v1/properties/:id/availability` include `extensions.bazaar` metadata (`info` and `schema`) from the x402 Bazaar extension. The metadata describes the query or path parameters and includes example JSON output only. The resource URL advertises the public HTTPS address: configure `TRUST_PROXY` behind a reverse proxy and/or set `X402_PUBLIC_BASE_URL` to the public origin.

The same discovery metadata is declared on `POST /api/escrows/initialize`. Hold and booking routes are not listed because they require a session. Bazaar discovery is kept on testnet only.

See [x402 Bazaar discovery](../../stellar/x402-protocol.md#bazaar-discovery-metadata) for the full metadata list and how to check whether the facilitator accepted a listing.

An agent can get a session with nothing but its Stellar wallet: it signs the challenge from `POST /api/auth/wallet-session/challenge`, sends the signature to `POST /api/auth/wallet-session/verify`, and exchanges the returned custom token for a Firebase ID token. See [Wallet sign-in](../../architecture/wallets-api.md#4-wallet-sign-in-for-agents). This is separate from `/api/auth/wallet/challenge` and `/api/auth/wallet/verify`, which link a wallet to an account that is already signed in.

## Availability and quote

Search reuses `safetrust.search_apartments` for location, maximum nightly price, guest-capacity, property-type, and total-stay-price filtering before pagination. `max_price` is a nightly-price ceiling; `max_total_price` is the quote total for the full stay, calculated as nightly price times the number of nights. `property_type` accepts a comma-separated list of `apartment`, `house`, and `cottage` values (case-insensitive). Each result includes its normalized `property_type`. The quote uses integer-cent arithmetic. A property is unavailable if it is not an active listing, a reservation with any status other than `cancelled` overlaps `[check_in, check_out)`, or an unexpired `pending_payment` or `active` booking hold overlaps those dates.

`nightly_price` comes from the apartment's `price`; `total` is `nightly_price × nights`; `deposit` is the apartment's fixed `warranty_deposit`; and `asset` is `USDC`. All monetary values are decimal strings, never floating-point numbers. Booking/escrow creation (Issue 21) must use the same `calculatePropertyQuote` function so the displayed quote and escrow amount cannot diverge.

Example availability response:

```json
{
  "property_id": "11111111-1111-4111-8111-111111111111",
  "available": true,
  "nights": 5,
  "nightly_price": "30.00",
  "total": "150.00",
  "deposit": "45.00",
  "asset": "USDC"
}
```
