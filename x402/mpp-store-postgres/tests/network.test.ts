import { assertPersistentStoreForMainnet } from '../src/network';

describe('assertPersistentStoreForMainnet', () => {
  it('refuses mainnet with an in-memory store', () => {
    expect(() => assertPersistentStoreForMainnet('mainnet', 'memory')).toThrow(
      /refuses to start on mainnet with a memory store/,
    );
  });

  it('refuses mainnet when the store kind is unknown', () => {
    expect(() => assertPersistentStoreForMainnet('mainnet', 'unknown')).toThrow(
      /refuses to start on mainnet/,
    );
  });

  it('allows mainnet with the PostgreSQL store', () => {
    expect(() =>
      assertPersistentStoreForMainnet('mainnet', 'postgres'),
    ).not.toThrow();
  });

  it('allows testnet and futurenet in memory (nothing of value at stake)', () => {
    expect(() => assertPersistentStoreForMainnet('testnet', 'memory')).not.toThrow();
    expect(() => assertPersistentStoreForMainnet('futurenet', 'memory')).not.toThrow();
  });
});
