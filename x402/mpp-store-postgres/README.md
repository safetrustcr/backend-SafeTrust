# @safetrust/mpp-store-postgres

PostgreSQL backing for [MPP](https://developers.stellar.org/docs/build/agentic-payments/mpp/charge-guide)
replay protection and settlement receipts.

Replaces `Store.memory()` in the MPP Charge service: the set of already-spent
payment credentials lives in the database instead of in the process, so it
survives a restart and is shared by every instance.

## Why memory is not enough

`Store.memory()` keeps used credentials in a `Map`:

* **Restart** — the map is gone, so a credential spent before the deploy is
  accepted again after it.
* **Several instances** — each process has its own map, so the same credential
  can be spent once per instance.
* **get-then-put** — read the value, decide, write it back. Two requests that
  read before either writes both see "unused" and both charge. The MPP SDK
  warns about exactly this: a store built from a separate read and write is not
  safe for replay protection.

## What this package provides

### `createPostgresStore()` — an `AtomicStore`

```ts
import { createPostgresStore, assertPersistentStoreForMainnet } from '@safetrust/mpp-store-postgres';

const store = createPostgresStore({ db: pool, pool, keyPrefix: 'mpp:' });

assertPersistentStoreForMainnet(network, store.kind); // refuses mainnet on memory
```

It satisfies the `Store.AtomicStore` contract from `mppx` (`get`, `put`,
`delete`, `update`), so it is a drop-in replacement where the service currently
passes `Store.memory()`.

`update()` is the important one. It runs inside a transaction that first takes a
transaction-scoped advisory lock on the key:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended($1, 0));
SELECT value FROM safetrust.mpp_store WHERE key = $1 ...;   -- read
-- run the callback, then apply set / noop / delete
COMMIT;
```

The lock serialises every `update()` for a key across all instances, so exactly
one concurrent caller observes `null` and wins. It is released by the server on
commit or rollback, so a crashed request cannot leave a key locked. Serialisation
failures (`40001`) and deadlocks (`40P01`) are retried — the callback is
re-invoked, which is why the MPP contract requires it to be synchronous and free
of side effects.

`put()` writes with no expiry on purpose: a plain put is not a licence to forget
a replay marker.

### Settlement receipts

```ts
import { recordSettlement } from '@safetrust/mpp-store-postgres';

// Before returning the paid data — pull mode moves the money immediately, so a
// lookup that fails after the charge must not happen and a receipt that is
// written after the response is a receipt that may never exist.
await recordSettlement(pool, {
  service: 'webhook:escrow-status',
  amount: '0.0050000',        // decimal string, never a JS number
  network: 'testnet',
  payerAddress,
  txHash,
});
```

`tx_hash` is `UNIQUE`, so recording the same payment twice returns the existing
receipt (`created: false`) instead of a duplicate.

* `markSettlement(db, txHash, 'confirmed' | 'failed')` — records the on-chain outcome.
* `recoverOnChainCharge(db, receipt)` — recovery for a charge that settled
  on-chain but was never recorded (the process died in between). Idempotent, so
  reconciliation can run repeatedly.
* `listUnconfirmedSettlements(db, olderThan)` — the reconciliation work queue.

### Retention

```ts
import { pruneExpiredStoreEntries } from '@safetrust/mpp-store-postgres';

await pruneExpiredStoreEntries(pool, { batchSize: 1000 });
```

Only rows with `expires_at <= now()` are removed. Rows with `expires_at IS NULL`
are permanent replay markers and are never pruned — deleting them would re-open
a credential that was already spent. Deletion is batched so a backlog does not
hold a long lock while the service is serving traffic.

### Mainnet guard

`assertPersistentStoreForMainnet(network, store.kind)` throws for `mainnet`
unless the store is `postgres`. On mainnet a lost credential means real money,
so an in-memory store is a startup error rather than a silent replay window.

## Database

Migration: `migrations/safetrust/1796700000000_mpp_postgres_store`
(`up.sql` / `down.sql`, reversible).

| Table | Purpose |
| --- | --- |
| `safetrust.mpp_store` | `key` (PK), `value` JSONB, `expires_at` (NULL = permanent), timestamps |
| `safetrust.mpp_settlements` | receipt per payment: `intent`, `service`, `amount NUMERIC(20,7)`, `network`, `payer_address`, `tx_hash` (UNIQUE), `store_key`, `status`, dates, `metadata` |

Amounts are `NUMERIC(20, 7)` — Stellar's 7 decimals, exact decimal arithmetic,
no binary float. The MPP service role (`mpp`) gets DML on these two tables only;
no grants are given to `hasura` and no Hasura metadata is added, so neither
table is a GraphQL surface.

## Tests

```bash
npm run type-check   # tsc --noEmit
npm test             # unit tests, no database needed
npm run test:integration   # needs MPP_TEST_DATABASE_URL + the migration applied
```

The integration suite covers the concurrency guarantees against a real
PostgreSQL: 20 parallel requests with the same credential (exactly one wins),
rejection after a restart, two instances sharing one database, `NUMERIC`
round-tripping without drift, idempotent recovery, and the Hasura lock-out.
