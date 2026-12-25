import type { Pool, PoolClient } from 'pg';

import type { AtomicStore, Change } from './types';

/** Anything that can run a query: a `Pool` or a checked-out `PoolClient`. */
export interface Queryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface PostgresStoreOptions {
  /** Pool (or a single client) pointed at the database holding the store table. */
  db: Queryable;
  /** Pool used for transactions. Required when `db` is a plain client. */
  pool?: Pool;
  /** Schema holding the store table. Defaults to `safetrust`. */
  schema?: string;
  /** Store table name. Defaults to `mpp_store`. */
  table?: string;
  /** Prefix prepended to every key, matching the MPP `Store` options. */
  keyPrefix?: string;
  /** Attempts for a serialisation failure/deadlock before giving up. Default 5. */
  maxAttempts?: number;
}

/**
 * Marks a store as durable. The MPP service refuses mainnet unless the store
 * reports a persistent backing — see `assertPersistentStoreForMainnet`.
 */
export type PersistentStore = AtomicStore & {
  readonly kind: 'postgres';
  /** Writes `value` with an expiry so the retention sweep may discard it. */
  putWithExpiry(key: string, value: unknown, expiresAt: Date | null): Promise<void>;
};

/** Identifiers are interpolated into SQL, so only allow plain ones. */
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** PostgreSQL SQLSTATE codes worth retrying: serialisation failure, deadlock. */
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

const UPSERT = (target: string) => `
  INSERT INTO ${target} (key, value, expires_at, updated_at)
  VALUES ($1, $2::jsonb, $3, NOW())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        expires_at = EXCLUDED.expires_at,
        updated_at = NOW()
`;

function sqlState(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * A PostgreSQL-backed `AtomicStore` for MPP.
 *
 * Why this exists: `Store.memory()` loses used credentials on restart and is
 * not shared between instances, so two requests can spend the same credential
 * (once per process, and again after every deploy). This store keeps the
 * markers in the database, where they outlive the process and are visible to
 * every instance.
 *
 * `update()` runs the read-modify-write inside one transaction that first takes
 * a transaction-scoped advisory lock on the key. That serialises concurrent
 * `update()` calls for the same key across instances, so exactly one caller can
 * observe "unused" and win. The lock is released automatically on commit or
 * rollback. A plain get-then-put is a lost-update race and must not be used for
 * replay protection.
 */
export function createPostgresStore(
  options: PostgresStoreOptions,
): PersistentStore {
  const schema = options.schema ?? 'safetrust';
  const table = options.table ?? 'mpp_store';

  if (!SAFE_IDENTIFIER.test(schema) || !SAFE_IDENTIFIER.test(table)) {
    throw new Error(
      `createPostgresStore: invalid schema/table identifier (${schema}.${table})`,
    );
  }

  const target = `${schema}.${table}`;
  const keyPrefix = options.keyPrefix ?? '';
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const transactional = options.pool ?? (options.db as Pool);

  const keyFor = (key: string) =>
    keyPrefix === '' ? key : `${keyPrefix}${key}`;

  /** Live (non-expired) value for a key, or `null`. */
  async function read(
    db: Queryable,
    key: string,
  ): Promise<unknown | null> {
    const { rows } = await db.query<{ value: unknown }>(
      `SELECT value FROM ${target}
        WHERE key = $1
          AND (expires_at IS NULL OR expires_at > NOW())`,
      [key],
    );
    const [row] = rows;
    return row ? row.value : null;
  }

  async function write(
    db: Queryable,
    key: string,
    value: unknown,
    expiresAt: Date | null,
  ): Promise<void> {
    await db.query(UPSERT(target), [
      key,
      JSON.stringify(value),
      expiresAt,
    ]);
  }

  return {
    kind: 'postgres',

    async get(key: string): Promise<unknown | null> {
      return read(options.db, keyFor(key));
    },

    async put(key: string, value: unknown): Promise<void> {
      // A plain put has no TTL: it is not a licence to forget a replay marker.
      await write(options.db, keyFor(key), value, null);
    },

    async putWithExpiry(
      key: string,
      value: unknown,
      expiresAt: Date | null,
    ): Promise<void> {
      await write(options.db, keyFor(key), value, expiresAt);
    },

    async delete(key: string): Promise<void> {
      await options.db.query(`DELETE FROM ${target} WHERE key = $1`, [
        keyFor(key),
      ]);
    },

    /**
     * Atomic read-modify-write.
     *
     * `fn` may be invoked more than once (transaction retries), so it must be
     * synchronous and side-effect free — exactly what the MPP contract requires.
     */
    async update<result>(
      key: string,
      fn: (current: unknown) => Change<unknown, result>,
    ): Promise<result> {
      const fullKey = keyFor(key);

      for (let attempt = 1; ; attempt += 1) {
        const client: PoolClient = await transactional.connect();

        try {
          await client.query('BEGIN');

          // Serialise every update for this key across all instances. The lock
          // is transaction-scoped, so it cannot leak past COMMIT/ROLLBACK.
          await client.query(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
            [fullKey],
          );

          const current = await read(client, fullKey);
          // Contract: synchronous, pure, retry-safe.
          const change = fn(current);

          switch (change.op) {
            case 'set':
              await write(client, fullKey, change.value, null);
              break;
            case 'delete':
              await client.query(`DELETE FROM ${target} WHERE key = $1`, [
                fullKey,
              ]);
              break;
            case 'noop':
              break;
            default: {
              const exhaustive: never = change;
              throw new Error(
                `createPostgresStore: unsupported change ${JSON.stringify(exhaustive)}`,
              );
            }
          }

          await client.query('COMMIT');
          return change.result;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined);

          const retryable = RETRYABLE_SQLSTATES.has(sqlState(error) ?? '');
          if (retryable && attempt < maxAttempts) {
            continue;
          }
          throw error;
        } finally {
          client.release();
        }
      }
    },
  };
}
