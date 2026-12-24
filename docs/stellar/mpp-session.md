# MPP Session: one-way payment channels (testnet)

MPP Session lets an agent that makes many small paid requests pay **off-chain**. The agent opens and funds a one-way payment channel once. Each request then carries a signed commitment for the new running total. SafeTrust closes the channel with the highest commitment in one transaction, and the contract returns the remainder to the agent.

| | Charge (x402 / MPP Charge) | Session |
|---|---|---|
| 100 paid requests | 100 on-chain payments | 1 funding + 1 closing transaction |
| Per-request cost | network fee each time | signature check only |

The service lives in [`x402/mpp-session`](../../x402/mpp-session). It uses `stellar.channel` from [`@stellar/mpp`](https://www.npmjs.com/package/@stellar/mpp) with a PostgreSQL store.

> **Testnet only.** The [one-way-channel contract](https://github.com/stellar-experimental/one-way-channel) is published under `stellar-experimental` and **has not been audited**. The service refuses to start unless `STELLAR_NETWORK=testnet`, and is off unless `MPP_SESSION_ENABLED=true`. Review the contract before considering mainnet.

## Flow

```mermaid
sequenceDiagram
  participant A as Agent
  participant C as Channel contract
  participant S as SafeTrust
  A->>C: deploy + fund (one transaction)
  A->>S: POST /mpp/session/channels {channel}
  S->>C: read code, recipient, asset, commitment key, balance, refund period
  loop each paid request
    A->>S: GET /resource (X-MPP-Channel: C...)
    S-->>A: 402 challenge (channel, amount, current cumulative)
    A->>S: retry with voucher(cumulative + price, signature)
    S-->>A: 200 + Payment-Receipt
  end
  S->>C: close(highest amount, its signature) (one transaction)
  C-->>A: remainder refunded
```

## Registering a channel

`POST /mpp/session/channels` with `{ "channel": "C..." }`. The body only names the contract; **every value is read from the network**, never from headers or the body:

| Check | Rejected with |
|---|---|
| Contract code (WASM hash) is in `MPP_SESSION_CHANNEL_WASM_HASHES` | `422 wasm_not_allowed` |
| Recipient (`to`) is the SafeTrust closing account | `422 wrong_recipient` |
| Token is `MPP_SESSION_CURRENCY` | `422 wrong_asset` |
| Commitment key is a valid ed25519 key (read from instance storage) | `400 invalid_channel` |
| Refund waiting period ≥ `MPP_SESSION_MIN_REFUND_WAITING_PERIOD` ledgers | `422 refund_period_too_short` |
| No `close_start` yet | `409 closing` |
| Nothing withdrawn yet | `409 already_withdrawn` |
| Balance ≥ `MPP_SESSION_MIN_DEPOSIT` | `422 insufficient_balance` |

Registering the same open channel again returns `200` with the existing record. `GET /mpp/session/channels?funder=G...` lists an agent's channels; `GET /mpp/session/channels/{channel}` shows the cumulative amount, paid-request count and close transaction.

## Choosing the channel for a request

The library binds one method instance to one fixed channel, so SafeTrust keeps one instance per registered channel, all sharing the same store.

- **Unpaid request:** the agent names one of its registered channels in `X-MPP-Channel`. The header only *selects* a channel: it must be registered and open, and the challenge carries that channel's current cumulative amount.
- **Paid request:** the channel comes from the credential's challenge, whose id is HMAC-bound with `MPP_SECRET_KEY`, so it is the channel SafeTrust issued the challenge for.

## What a voucher must pass

`stellar.channel` verifies, under the store's atomic update:

- the challenge is ours and unused (**replays are rejected**);
- the commitment is at least the previous cumulative plus the price (**lower or repeated commitments are rejected**);
- the ed25519 signature matches the channel's commitment key (**badly signed commitments are rejected**);
- on-chain: recipient and asset match, no effective close, and the commitment does not exceed the balance (**over-balance commitments are rejected**).

Requests may only send `voucher` credentials. A `close` credential is refused with `400 action_not_allowed`: only the close job closes channels.

### Parallel requests

`safetrust.mpp_session_store` implements the store's `update()` as one transaction holding a `pg_advisory_xact_lock` on the key. Concurrent vouchers on one channel are serialised across all service instances, so two requests cannot both build on the same cumulative amount: one is accepted, the other gets a fresh `402`.

### Highest amount and its signature

`@stellar/mpp` stores only the cumulative amount, but closing needs the amount **and** its signature. `withCommitmentCapture` wraps the store so the signature of the voucher being verified is written **in the same atomic update** as its amount. If the write does not match the request's voucher it is refused and the request is not served. After a restart the latest commitment and signature are still in PostgreSQL.

## Closing

The close job (`npm run close-job`, or the timer in `npm start`) closes a channel when:

| Reason | When |
|---|---|
| `refund_started` | the agent called `close_start` (checked first, so SafeTrust settles before the refund window opens) |
| `near_empty` | balance minus the cumulative amount is below `MPP_SESSION_NEAR_EMPTY` |
| `idle` | no voucher for `MPP_SESSION_IDLE_CLOSE_MINUTES` |

Closing is safe to retry:

1. The cumulative record is frozen (`settling`) in one atomic update, so no voucher is accepted after the closing amount is chosen.
2. If the chain already shows `withdrawn ≥ amount`, the close is recorded, not sent again.
3. The signed transaction's hash and envelope are stored in `mpp_session_channels` **before** broadcast. A retry looks the hash up: it resubmits the identical envelope while it is still valid, and only builds a new one after it failed or expired.
4. A session advisory lock ensures one worker per channel.

The contract itself pays only `amount − withdrawn`, so a duplicate close can never pay twice. The signer refuses any transaction that is not exactly one `close` call on the channel, authorised only by the source account, with a fee of at most 1 XLM.

A channel with no payments is marked closed without a transaction: there is no commitment to close with, and the agent reclaims its deposit with `close_start` and `refund`.

### Closing key

`MPP_SESSION_CLOSE_SECRET` signs closes and is the channel recipient, so it receives the payouts (sweep them to treasury). Keep only enough XLM on it for fees: the service warns when it holds more than `MPP_SESSION_CLOSING_MAX_XLM`. The logger redacts every Stellar secret seed and any field whose name looks secret, and configuration errors never echo the value.

## Checking that the amounts match

Each paid request writes a row to `safetrust.mpp_session_payments` with the amount it added. When a channel closes, the job logs `mpp_session.channel_closed` with `reconciled: true` when the sum of those rows equals the closed amount. On-chain, the contract's `withdrawn` equals that amount.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `MPP_SESSION_ENABLED` | `false` | Feature flag. |
| `STELLAR_NETWORK` | `testnet` | Must be `testnet`. |
| `MPP_SESSION_CLOSE_SECRET` | — | Closing key; also the channel recipient. Required when enabled. |
| `MPP_SECRET_KEY` | — | ≥ 32 characters; HMAC key for challenges. Required when enabled. |
| `MPP_SESSION_CHANNEL_WASM_HASHES` | — | Comma-separated hex WASM hashes of reviewed contract builds. Required when enabled. |
| `MPP_SESSION_CURRENCY` | testnet USDC SAC | Token contract channels must use. |
| `MPP_SESSION_PRICE` | `0.005` | Price per request. |
| `MPP_SESSION_MIN_DEPOSIT` | `0.05` | Minimum channel balance at registration. |
| `MPP_SESSION_MIN_REFUND_WAITING_PERIOD` | `17280` | Minimum refund waiting period in ledgers (~24 h). |
| `MPP_SESSION_IDLE_CLOSE_MINUTES` | `60` | Idle close threshold. |
| `MPP_SESSION_NEAR_EMPTY` | 2 × price | Close when less than this remains. |
| `MPP_SESSION_CLOSING_MAX_XLM` | `25` | Warn above this XLM balance on the closing account. |
| `MPP_SESSION_CLOSE_JOB_INTERVAL_SECONDS` | `60` | Close job period inside `npm start`. |
| `MPP_SESSION_CLOSE_JOB` | `true` | Set `false` to run the job separately. |
| `MPP_SESSION_RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC. |
| `MPP_SESSION_DATABASE_URL` / `DATABASE_URL` | — | PostgreSQL (migration `1796700000000_mpp_session_channels`). |
| `MPP_SESSION_PORT` | `3402` | HTTP port. |

### Pinning the contract build

Build the reviewed commit and pin the hash of **your** build:

```bash
git clone https://github.com/stellar-experimental/one-way-channel && cd one-way-channel
git checkout 25dea1b303495a7a4184af7605bbb7671ff08da6
stellar contract build
sha256sum target/wasm32v1-none/release/channel.wasm
```

Built with rustc 1.98.1, soroban-sdk 25.3.0 and stellar-cli 28.1.0, this gives `22c13aa4fc4d77235edec48bb5e4b85fe7c345b3f7b0f52be189d308edebeddd`. Other toolchains can produce a different hash; channels must be deployed from the build you pinned.

## Tests

- `npm test`: unit tests (no network, no database).
- `MPP_SESSION_TEST_DATABASE_URL=... npm run test:integration`: real PostgreSQL. Parallel vouchers from two pools, monotonic highest-with-signature, restart then close, parallel registration, close lock.
- `MPP_SESSION_TEST_DATABASE_URL=... CHANNEL_WASM=.../channel.wasm npm run testnet:e2e`: full testnet run. One funding and one closing transaction, at least 10 paid requests, replayed / lower / badly signed / over-balance / parallel same-amount commitments rejected, a restart mid-run, and on-chain amount = sum of paid requests.

## Not covered here

- Mounting session payments on the paid property services: those arrive with the MPP service in #927 / #926, which mounts `gateway.payment()` like `/mpp/session/v1/ping`.
- Swapping `createPostgresStore` for the shared MPP store from #928 once it lands: `withCommitmentCapture` accepts any linearizable `AtomicStore`.
