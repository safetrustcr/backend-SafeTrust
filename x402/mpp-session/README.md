# @safetrust/mpp-session

MPP Session payments over Stellar one-way payment channels, **testnet only**. An agent funds a channel once, pays each request with a signed commitment, and SafeTrust closes the channel with the highest commitment in one transaction.

Design, security checks and configuration: [docs/stellar/mpp-session.md](../../docs/stellar/mpp-session.md).

```bash
npm ci
npm test                       # unit tests
npm run test:integration       # needs MPP_SESSION_TEST_DATABASE_URL
npm run testnet:e2e            # needs MPP_SESSION_TEST_DATABASE_URL and CHANNEL_WASM
npm run build && npm start     # service + close job (needs MPP_SESSION_ENABLED=true)
npm run close-job              # one close-job pass, for cron
```

Apply `migrations/safetrust/1796700000000_mpp_session_channels/up.sql` before starting.

## Dependency notes

- `@stellar/mpp@0.7.1` (latest) requires `mppx@^0.6.29` and `@stellar/stellar-sdk@^15.1.0`, so this package pins those rather than sharing the webhook's SDK 17.
- `mppx@0.6` declares `viem` as a peer. `viem@2.57.0` is pinned because later releases declare an `mppx>=0.17` peer range that conflicts. Stellar does not use viem at runtime.
- `@stellar/mpp` and `mppx` are ESM-only. The package compiles to CommonJS and loads them through Node 24's `require(esm)`; Jest runs with `--experimental-vm-modules` for the same reason.
