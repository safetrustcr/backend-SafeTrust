import type { Queryable } from './store';

/** Identifiers are interpolated into SQL, so only allow plain ones. */
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export interface PruneExpiredStoreEntriesOptions {
  /**
   * Optional lower cutoff for delayed cleanup. Never widens the window: the
   * effective cutoff is capped at the database clock.
   */
  before?: Date;
  /** Rows deleted per sweep. Default 1000, clamped to 10 000. */
  batchSize?: number;
  /** Schema holding the store table. Defaults to `safetrust`. */
  schema?: string;
  /** Store table name. Defaults to `mpp_store`. */
  table?: string;
}

/**
 * Deletes store entries whose expiry has passed.
 *
 * Three rules matter here:
 *
 *  1. Rows with `expires_at IS NULL` are **never** deleted. They are the
 *     credential markers that still protect against replay; pruning them would
 *     re-open a credential that was already spent.
 *  2. Only rows that were explicitly written with an expiry are candidates, so
 *     the sweep cannot empty the replay table by accident.
 *  3. The cutoff comes from the database clock, not the application clock.
 *     `get()` compares against `NOW()` in the same database, so a host whose
 *     clock runs ahead would otherwise prune markers that a read still treats
 *     as live. An explicit `before` narrows the window; it cannot widen it.
 *
 * Deletion is batched so a large backlog does not hold a long lock on the table
 * while the MPP service is serving traffic.
 */
export async function pruneExpiredStoreEntries(
  db: Queryable,
  options: PruneExpiredStoreEntriesOptions = {},
): Promise<number> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 1000, 10_000));
  const schema = options.schema ?? 'safetrust';
  const table = options.table ?? 'mpp_store';

  if (!SAFE_IDENTIFIER.test(schema) || !SAFE_IDENTIFIER.test(table)) {
    throw new Error(
      `pruneExpiredStoreEntries: invalid schema/table identifier (${schema}.${table})`,
    );
  }

  const target = `${schema}.${table}`;

  // `LEAST` ignores NULL arguments, so a missing `before` falls back to the
  // database clock while a supplied one can only move the cutoff earlier.
  const cutoff = 'LEAST($1::timestamptz, NOW())';

  const { rowCount } = await db.query(
    `DELETE FROM ${target}
      WHERE expires_at IS NOT NULL
        AND expires_at <= ${cutoff}
        AND key IN (
        SELECT key
          FROM ${target}
         WHERE expires_at IS NOT NULL
           AND expires_at <= ${cutoff}
         ORDER BY expires_at ASC
         LIMIT $2
      )`,
    [options.before ?? null, batchSize],
  );

  return rowCount ?? 0;
}
