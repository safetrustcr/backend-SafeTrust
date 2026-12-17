/**
 * PostgreSQL backing for MPP replay protection and settlement receipts.
 *
 * Drop-in replacement for `Store.memory()` in the MPP service (#927):
 *
 * ```ts
 * import { createPostgresStore } from '@safetrust/mpp-store-postgres';
 *
 * const store = createPostgresStore({ pool, keyPrefix: 'mpp:' });
 * assertPersistentStoreForMainnet(network, store.kind); // refuse mainnet on memory
 * ```
 *
 * The store satisfies the `Store.AtomicStore` contract from `mppx`; see
 * `tests/compat.type-test.ts` for the compile-time proof.
 */

export type { AtomicStore, Change, Store, StoreItemMap, Update } from './types';

export {
  createPostgresStore,
  type PersistentStore,
  type PostgresStoreOptions,
  type Queryable,
} from './store';

export {
  findSettlementByTxHash,
  listUnconfirmedSettlements,
  markSettlement,
  recordSettlement,
  recoverOnChainCharge,
  type MppNetwork,
  type RecordedSettlement,
  type SettlementReceipt,
  type SettlementStatus,
} from './settlements';

export { pruneExpiredStoreEntries } from './retention';

export {
  assertPersistentStoreForMainnet,
  type StoreKind,
} from './network';
