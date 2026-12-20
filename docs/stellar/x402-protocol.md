# x402 and MPP — Agentic Payments on Stellar

SafeTrust supports the official `@x402` Stellar protocol and the Machine
Payments Protocol (MPP) for agentic payments. Both protocols can pay for
apartment data; escrow and booking payments remain on x402.

## When to use x402 or MPP

| Use case | Protocol | Payment behavior |
|---|---|---|
| Escrow initialization, holds, and bookings | x402 | Facilitator-backed settlement; booking fees are recorded in `x402_settlements`. |
| Apartment listing and detail reads | x402 or MPP | 0.005 USDC for each successful request. |
| MPP-compatible agent reading apartment data | MPP Charge | Pull mode transfers USDC on-chain once per successful request and returns a `Payment-Receipt`. |

Use x402 for workflows that depend on the webhook's settlement ledger, and
use MPP when an agent specifically supports its `stellar.charge` intent. The
MPP service is separate from the webhook so its payment signing key is never
installed in the webhook.

## x402 payment flow

SafeTrust uses `@x402/express`, `@x402/core`, and `@x402/stellar`. For apartment
reads, the route validates the request and runs the lookup before the middleware
settles a verified payment. Invalid requests, missing apartments, and failed
lookups are not charged. A successful response is released only after the
facilitator confirms settlement.

For escrow initialization, the middleware verifies payment before invoking
the handler and settles after a successful handler response. Because the
handler may persist the escrow before settlement, an unsuccessful settlement
can leave an escrow record without a settled payment; retries should follow
the recovery procedure below.

The testnet facilitator defaults to `https://x402.org/facilitator`. Mainnet
requires an operator-configured facilitator URL and may require
`X402_FACILITATOR_API_KEY`. The receiving wallet must have a USDC trustline.

## MPP apartment data flow

The MPP service listens on port `3001` in Compose and serves:

- `GET /api/apartments` — search and list apartments.
- `GET /api/apartments/:id` — retrieve one apartment.

For a request without a payment credential, it returns `402 Payment Required`
with a `WWW-Authenticate: Payment` challenge for 50,000 USDC base units. It
does not look up data at this stage. On the credential retry, it validates the
request and fetches the data from the webhook over an internal route signed
with an HMAC over the method, path, timestamp, and body. Only after a
successful lookup does it charge and return the data with a `Payment-Receipt`.
Invalid input, missing data, and lookup failures do not trigger a charge.

The webhook compares signatures in constant time, rejects timestamps outside
the replay window, and refuses internal requests when the shared secret is
missing or invalid. `MPP_SECRET_KEY` and the optional `MPP_FEE_PAYER_SECRET`
belong only in the MPP service; `MPP_INTERNAL_SECRET` is shared with the
webhook.

The MPP replay-protection store is in memory. The service therefore refuses
mainnet configuration and should run as a single testnet instance.

## Escrow initialization retries

When `X402_ENABLED=false`, the x402 escrow initialization route fails closed.
When enabled, it requires a valid `PAYMENT-SIGNATURE`. The Trustless Work HMAC
bypass was removed; the backend learns escrow state by polling instead.

SafeTrust enforces booking idempotency through
`safetrust.x402_settlements`. A fresh payment on a retry can still be charged
even when the escrow already exists. Before signing another payment after a
lost response, inspect the original transaction and query the escrow status.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `X402_ENABLED` | `false` | Enables x402 payment on gated routes. |
| `X402_FACILITATOR_URL` | Testnet default | Facilitator URL; required explicitly on mainnet. |
| `X402_FACILITATOR_API_KEY` | Empty | Optional bearer credential for the facilitator. |
| `MPP_ENABLED` | `false` | Enables MPP service and its webhook internal routes. |
| `MPP_SECRET_KEY` | Empty | MPP service signing secret; required when MPP is enabled. |
| `MPP_INTERNAL_SECRET` | Empty | Shared HMAC secret; required when MPP is enabled. |
| `MPP_FEE_PAYER_SECRET` | Empty | Optional Stellar fee-payer key for pull mode. |
| `SAFETRUST_PLATFORM_WALLET` | Placeholder | USDC recipient wallet; must be a valid Stellar public key. |
| `STELLAR_NETWORK` | `testnet` | Payment network. MPP only permits testnet while its store is in memory. |

`SAFETRUST_PLATFORM_WALLET` must establish a trustline for the native USDC
asset. The mainnet USDC SAC is
`CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75`; the testnet SAC is
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.

Set real secrets through the deployment secret manager. Startup rejects missing
or placeholder payment configuration when the corresponding service is enabled.
