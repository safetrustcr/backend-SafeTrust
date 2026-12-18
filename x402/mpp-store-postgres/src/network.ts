import type { MppNetwork } from './settlements';

/** Store kinds that survive a restart and are shared by every instance. */
export type StoreKind = 'postgres' | 'memory' | 'unknown';

/**
 * Mainnet requires a durable store.
 *
 * On mainnet a lost credential means real money: a restart with an in-memory
 * store forgets every credential already spent, so the same payment can be
 * replayed for free. Testnet and futurenet may run in memory because nothing of
 * value is at stake.
 *
 * Call this at startup, after the store is chosen, so a misconfigured mainnet
 * deployment fails loudly instead of silently accepting replays.
 */
export function assertPersistentStoreForMainnet(
  network: MppNetwork,
  storeKind: StoreKind,
): void {
  if (network === 'mainnet' && storeKind !== 'postgres') {
    throw new Error(
      `MPP refuses to start on mainnet with a ${storeKind} store: replay protection must survive restarts and be shared between instances. Configure the PostgreSQL store (MPP_DATABASE_URL) or run on testnet.`,
    );
  }
}
