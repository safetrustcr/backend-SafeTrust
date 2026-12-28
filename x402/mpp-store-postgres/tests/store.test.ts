import { createPostgresStore } from '../src/store';

type Row = Record<string, unknown>;
type Handler = (text: string, values?: unknown[]) => { rows: Row[]; rowCount: number | null };

class FakeClient {
  public readonly queries: Array<{ text: string; values?: unknown[] }> = [];
  public released = false;

  constructor(private readonly handler: Handler) {}

  async query(text: string, values?: unknown[]) {
    this.queries.push({ text, values });
    return this.handler(text, values);
  }

  release() {
    this.released = true;
  }
}

/** Minimal in-memory stand-in for the store table + transaction plumbing. */
function makeDb(
  seed: Record<string, unknown> = {},
  options: { failFirstWith?: string } = {},
) {
  const table = new Map<string, { value: unknown; expiresAt: Date | null }>(
    Object.entries(seed).map(([key, value]) => [key, { value, expiresAt: null }]),
  );

  let failuresLeft = options.failFirstWith ? 1 : 0;
  const clientQueries: string[] = [];
  let lastClient: FakeClient | undefined;

  const handler: Handler = (text, values) => {
    const sql = text.replace(/\s+/g, ' ').trim();

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
      clientQueries.push(sql);
      return { rows: [], rowCount: null };
    }

    if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
      clientQueries.push('LOCK');
      return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
    }

    if (failuresLeft > 0) {
      failuresLeft -= 1;
      const error = Object.assign(new Error('serialization failure'), {
        code: options.failFirstWith,
      });
      throw error;
    }

    if (sql.startsWith('SELECT value FROM')) {
      const key = values?.[0] as string;
      const row = table.get(key);
      const live = row && (row.expiresAt === null || row.expiresAt > new Date());
      return { rows: live ? [{ value: row.value }] : [], rowCount: live ? 1 : 0 };
    }

    if (sql.startsWith('INSERT INTO')) {
      const [key, json, expiresAt] = values as [string, string, Date | null];
      table.set(key, { value: JSON.parse(json), expiresAt });
      return { rows: [{ id: 'row-id' }], rowCount: 1 };
    }

    if (sql.startsWith('DELETE FROM')) {
      const key = values?.[0] as string;
      const existed = table.delete(key);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    throw new Error(`unexpected SQL in test: ${sql}`);
  };

  const pool = {
    connect: async () => {
      lastClient = new FakeClient(handler);
      return lastClient;
    },
    query: async (text: string, values?: unknown[]) => handler(text, values),
  };

  return {
    pool: pool as never,
    table,
    clientQueries,
    get lastClient() {
      return lastClient;
    },
  };
}

describe('createPostgresStore', () => {
  it('returns null for a key that was never written', async () => {
    const { pool } = makeDb();
    const store = createPostgresStore({ db: pool as never, pool: pool as never });

    await expect(store.get('credential-1')).resolves.toBeNull();
  });

  it('applies the key prefix to every operation', async () => {
    const { pool, table } = makeDb();
    const store = createPostgresStore({
      db: pool as never,
      pool: pool as never,
      keyPrefix: 'mpp:',
    });

    await store.put('credential-1', { spent: true });

    expect(table.has('mpp:credential-1')).toBe(true);
    expect(table.has('credential-1')).toBe(false);
    await expect(store.get('credential-1')).resolves.toEqual({ spent: true });
  });

  it('only reads entries that have not expired', async () => {
    const expired = new Date(Date.now() - 60_000);
    const { pool, table } = makeDb();
    table.set('stale', { value: { spent: true }, expiresAt: expired });

    const store = createPostgresStore({ db: pool as never, pool: pool as never });

    await expect(store.get('stale')).resolves.toBeNull();
  });

  it('writes JSON so the value round-trips through jsonb', async () => {
    const { pool, table } = makeDb();
    const store = createPostgresStore({ db: pool as never, pool: pool as never });
    const value = { credential: 'abc', nested: { at: '2026-12-18T00:00:00Z' } };

    await store.put('k', value);

    expect(table.get('k')?.value).toEqual(value);
    expect(table.get('k')?.expiresAt).toBeNull();
  });

  it('never sets an expiry on a plain put, so replay markers are permanent', async () => {
    const { pool, table } = makeDb();
    const store = createPostgresStore({ db: pool as never, pool: pool as never });

    await store.put('k', { spent: true });

    expect(table.get('k')?.expiresAt).toBeNull();
  });

  it('deletes a key', async () => {
    const { pool, table } = makeDb({ k: { spent: true } });
    const store = createPostgresStore({ db: pool as never, pool: pool as never });

    await store.delete('k');

    expect(table.has('k')).toBe(false);
  });

  describe('update', () => {
    it('takes an advisory lock before reading, then commits', async () => {
      const db = makeDb();
      const store = createPostgresStore({ db: db.pool as never, pool: db.pool as never });

      await store.update('k', () => ({ op: 'noop', result: null }));

      expect(db.clientQueries).toEqual(['BEGIN', 'LOCK', 'COMMIT']);
      expect(db.lastClient?.released).toBe(true);
    });

    it('writes the value when the callback returns set', async () => {
      const { pool, table } = makeDb();
      const store = createPostgresStore({ db: pool as never, pool: pool as never });

      const result = await store.update('k', () => ({
        op: 'set',
        value: { spent: true },
        result: 'accepted',
      }));

      expect(result).toBe('accepted');
      expect(table.get('k')?.value).toEqual({ spent: true });
    });

    it('leaves the row untouched when the callback returns noop', async () => {
      const { pool, table } = makeDb({ k: { spent: true } });
      const store = createPostgresStore({ db: pool as never, pool: pool as never });

      const result = await store.update('k', () => ({
        op: 'noop',
        result: 'rejected',
      }));

      expect(result).toBe('rejected');
      expect(table.get('k')?.value).toEqual({ spent: true });
    });

    it('removes the row when the callback returns delete', async () => {
      const { pool, table } = makeDb({ k: { spent: true } });
      const store = createPostgresStore({ db: pool as never, pool: pool as never });

      await store.update('k', () => ({ op: 'delete', result: null }));

      expect(table.has('k')).toBe(false);
    });

    it('passes the current value to the callback so replay is detectable', async () => {
      const { pool } = makeDb({ k: { spent: true } });
      const store = createPostgresStore({ db: pool as never, pool: pool as never });
      const seen: unknown[] = [];

      await store.update('k', (current) => {
        seen.push(current);
        return { op: 'noop', result: null };
      });

      expect(seen).toEqual([{ spent: true }]);
    });

    it('retries the callback after a serialisation failure', async () => {
      const { pool, table } = makeDb({}, { failFirstWith: '40001' });
      const store = createPostgresStore({
        db: pool as never,
        pool: pool as never,
        maxAttempts: 3,
      });
      const callback = jest.fn(() => ({
        op: 'set' as const,
        value: { spent: true },
        result: 'ok',
      }));

      await expect(store.update('k', callback)).resolves.toBe('ok');

      expect(callback).toHaveBeenCalledTimes(1);
      expect(table.get('k')?.value).toEqual({ spent: true });
    });

    it('gives up after maxAttempts retryable failures', async () => {
      const { pool } = makeDb({}, { failFirstWith: '40001' });
      const store = createPostgresStore({
        db: pool as never,
        pool: pool as never,
        maxAttempts: 2,
      });

      // Second attempt succeeds here, proving the loop stops when attempts run out.
      await expect(
        store.update('k', () => ({ op: 'noop', result: 'ok' })),
      ).resolves.toBe('ok');

      const alwaysFailing = makeDb({}, { failFirstWith: '40P01' });
      const stubborn = createPostgresStore({
        db: alwaysFailing.pool as never,
        pool: alwaysFailing.pool as never,
        maxAttempts: 1,
      });
      await expect(
        stubborn.update('k', () => ({ op: 'noop', result: 'ok' })),
      ).rejects.toThrow(/deadlock|serialization/);
    });

    it('rolls back and rethrows a non-retryable error, releasing the client', async () => {
      const client = {
        queries: [] as string[],
        released: false,
        async query(text: string) {
          const sql = text.replace(/\s+/g, ' ').trim();
          this.queries.push(sql);
          if (sql.startsWith('SELECT value FROM')) {
            throw Object.assign(new Error('boom'), { code: '22P02' });
          }
          return { rows: [], rowCount: 0 };
        },
        release() {
          this.released = true;
        },
      };

      const failing = { connect: async () => client };
      const brokenStore = createPostgresStore({
        db: failing as never,
        pool: failing as never,
      });

      await expect(
        brokenStore.update('k', () => ({ op: 'noop', result: null })),
      ).rejects.toThrow('boom');

      expect(client.released).toBe(true);
      expect(client.queries).toContain('ROLLBACK');
      expect(client.queries).not.toContain('COMMIT');
    });
  });

  it('rejects identifiers that are not plain schema/table names', () => {
    const { pool } = makeDb();

    expect(() =>
      createPostgresStore({ db: pool as never, pool: pool as never, schema: 'public; DROP TABLE x' }),
    ).toThrow(/invalid schema\/table identifier/);

    expect(() =>
      createPostgresStore({ db: pool as never, pool: pool as never, table: 'mpp_store"--' }),
    ).toThrow(/invalid schema\/table identifier/);
  });

  it('reports itself as a persistent store', () => {
    const { pool } = makeDb();
    const store = createPostgresStore({ db: pool as never, pool: pool as never });

    expect(store.kind).toBe('postgres');
  });
});
