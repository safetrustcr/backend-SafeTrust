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

The testnet facilitator defaults to the Bazaar-enabled
`https://vellar-facilitator-testnet-production.up.railway.app`. Mainnet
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

## Price precision

Prices keep all 7 USDC decimals, so 0.005 USDC is charged as 0.005 USDC.
`webhook/src/lib/usdc-price.ts` formats every x402 price. A price that is zero,
negative or has more than 7 decimals stops the webhook at startup. The helper's
output is also part of the settlement idempotency key, so its format must not
change for amounts that have already been charged.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `X402_ENABLED` | `false` | Enables x402 payment on gated routes. |
| `X402_FACILITATOR_URL` | Vellar testnet facilitator | Facilitator URL; required explicitly on mainnet. |
| `X402_FACILITATOR_API_KEY` | Empty | Optional bearer credential for the facilitator. |
| `X402_PUBLIC_BASE_URL` | Empty | Public HTTP(S) origin advertised in x402 resource URLs; use behind a reverse proxy. |
| `TRUST_PROXY` | `false` | Trusted proxy hop count, so resource URLs use the forwarded protocol and host. |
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

## Testnet facilitators

- **Default (Bazaar-enabled) — Vellar Testnet**: `https://vellar-facilitator-testnet-production.up.railway.app`
  - **Status**: Live, publicly reachable without an API key (HTTP 200 on `/supported`, checked 2026-12-18).
  - **Supported Scheme**: `exact` (and `upto`)
  - **Supported Network**: `stellar:testnet`
  - **Extensions**: `["bazaar"]` — lists settled resources in its Bazaar catalog (`/discovery/search`, `/discovery/resources`).
  - **Fee Sponsorship**: `extra.areFeesSponsored: true`.
  - **API Key**: Not required.
  - **Caveats**: Community-run, testnet only, and not independently audited. The hosted instance runs on a free tier, so the first request after an idle period can take up to a minute.
- **Alternative Bazaar-enabled testnet facilitator — Rail402**: `https://facilitator.rail402.dev` (documented by Rail402; community-run, testnet, not independently audited).
- **x402.org/facilitator**: publicly reachable without an API key and supports `exact` on `stellar:testnet`, but its `/supported` response does not list `bazaar`. Payments settle, but the resource is not cataloged for discovery.
- **OpenZeppelin Testnet**: `https://channels.openzeppelin.com/x402/testnet` — returns HTTP 401 Unauthorized without an API key; requires an OpenZeppelin Channels account and key.

An absent USDC trustline on the platform wallet makes the transfer fail with
`Error(Contract, #13)`.

## Bazaar discovery metadata

The `bazaar` extension is registered on the resource server (`bazaarResourceServerExtension`) and declared per route with `declareDiscoveryExtension` from `@x402/extensions/bazaar`. On testnet the `402` body and the base64 `PAYMENT-REQUIRED` header contain `extensions.bazaar` with `info` and JSON Schema `schema`; example values only, never real user or listing data. Mainnet deliberately omits the extension and discovery metadata: the community Bazaar facilitators are not independently audited, so discovery stays on testnet.

| Route | Method | Discovery input | Example output |
|---|---|---|---|
| `/api/v1/properties/search` | `GET` | `check_in`, `check_out`, `guests` (required); `location`, `min_bedrooms`, `max_price`, `page`, `limit` (optional) | Property list with USDC quote fields, `page`, `limit`, `has_more` |
| `/api/v1/properties/:id/availability` | `GET` | `check_in`, `check_out`, `guests` plus `id` path parameter | Availability and USDC quote |
| `/api/escrows/initialize` | `POST` | JSON body: `contract_id`, `marker`, `approver`, `releaser`, `amount`, `escrow_type`, `asset_code`, `reservation_id` | `{ "success": true }` |

Hold and booking routes (`/api/v1/bookings/hold`, `/api/v1/bookings`) are not listed because they require a session. Apartment reads (`/api/apartments`, `/api/apartments/:id`) are paid but do not advertise discovery metadata.

### Public resource URL behind a proxy

The advertised `resource.url` and Bazaar `routeTemplate` use the full public path (for example `/api/v1/properties/:id/availability`). When the service runs behind a reverse proxy:

- Set `TRUST_PROXY` to the proxy hop count (for example `1`) so Express uses `X-Forwarded-Proto` and `X-Forwarded-Host`. The proxy must overwrite both headers rather than pass client values through; otherwise a client can choose the advertised origin.
- Or set `X402_PUBLIC_BASE_URL` to the public HTTPS origin (for example `https://api.safetrust.example`). This overrides the protocol and host advertised in x402 resource URLs.

### Checking whether a listing was accepted

Cataloging happens after a payment **settles** through a Bazaar-enabled facilitator; `/verify` alone catalogs nothing. Stock x402 clients echo `resource` and `extensions` from the `402` challenge into the payment payload. Vellar requires that echo: a custom client that omits it settles the payment but is not listed.

1. Confirm the facilitator supports discovery: `GET <FACILITATOR_URL>/supported` must include `"bazaar"` in `extensions` and `stellar:testnet` `exact` in `kinds`.
2. Request an unpaid paid route and decode `PAYMENT-REQUIRED`: check that `resource.url` is the public HTTPS address and that `extensions.bazaar` passes `validateDiscoveryExtension`.
3. Send a paid testnet request. The stock `HTTPFacilitatorClient` logs the facilitator's `EXTENSION-RESPONSES` header, and SafeTrust also records a structured `x402.bazaar_catalog_outcome` or `x402.bazaar_catalog_rejected` log line with the facilitator's `status`/`cataloged`, `code`, `reason`, and `rejectedReason`.
   - Rail402 shape: `{ "bazaar": { "status": "success" | "processing" | "rejected", "code": "...", "rejectedReason": "..." } }`.
   - Vellar shape: `{ "bazaar": { "cataloged": true | false, "reason": "..." } }`.
4. Query the catalog, for example:
   ```bash
   curl -s "https://vellar-facilitator-testnet-production.up.railway.app/discovery/search?query=SafeTrust%20property&network=stellar:testnet"
   curl -s "https://vellar-facilitator-testnet-production.up.railway.app/discovery/resources?payTo=<SAFETRUST_PLATFORM_WALLET>&network=stellar:testnet"
   ```
5. If the listing was rejected, record the rejection reason from `EXTENSION-RESPONSES` or the `x402.bazaar_catalog_rejected` log. Typical reasons include `bazaar_resource_unsafe` (not a public host or not HTTPS), `schema_validation_failed`, and `invalid_payto`/`unbound_payto`. A facilitator catalog failure never blocks settlement or the route response; the paid response and `PAYMENT-RESPONSE` are still returned.
