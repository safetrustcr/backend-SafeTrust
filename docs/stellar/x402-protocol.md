# When to use x402 or MPP

SafeTrust supports both x402 and the Machine Payments Protocol (MPP) for
machine-accessible apartment data. Both charge 0.005 USDC for a successful
read. MPP uses Stellar's `charge` intent in pull mode, settling one USDC
transfer on-chain for each request.

## Apartment data

The MPP service listens on port `3001` in Compose. The two paid data services
are:

- `GET /api/apartments` — search and list apartments.
- `GET /api/apartments/:id` — retrieve one apartment.

Use the x402 endpoint directly on the webhook when the caller already supports
x402. Alternatively, send the same request to the MPP service, which returns an
MPP `Payment` challenge and includes a payment receipt with a successful
response. MPP looks up the requested data before submitting the charge, so
invalid inputs, missing records, and lookup failures are not charged.

The MPP service calls the webhook's internal apartment routes using a
timestamped HMAC over the HTTP method, request path, timestamp, and body. The
webhook rejects unsigned, modified, expired, and misconfigured internal calls.

## Escrows and bookings

Use x402 for escrow holds and bookings. Those payment workflows remain tied to
the webhook's `x402_settlements` records and are not routed through MPP.

## Configuration and network

Set `MPP_ENABLED=true`, `MPP_SECRET_KEY`, `MPP_INTERNAL_SECRET`, and
`SAFETRUST_PLATFORM_WALLET` to enable MPP. `MPP_FEE_PAYER_SECRET` is optional.
The current replay-protection store is in memory, so the MPP service refuses
mainnet configuration and should run as a single instance on testnet.
