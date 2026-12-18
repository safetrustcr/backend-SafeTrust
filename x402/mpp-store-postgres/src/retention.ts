import type { Queryable } from './store';

/**
 * Deletes store entries whose expiry has passed.
 *
 * Two rules matter here:
 *
 *  1. Rows with `expires_at IS NULL` are **never** deleted. They are the
 *     credential markers that still protect against replay; pruning them would
 *     re-open a credential that was already spent.
 *  2. Only rows that were explicitly written with an expiry are candidates, so
 *     the sweep cannot empty the replay table by accident.
 *
 * Deletion is batched so a large backlog does not hold a long lock on the table
 * while the MPP service is serving traffic.
 */
export async function pruneExpiredStoreEntries(
  db: Queryable,
  options: { before?: Date; batchSize?: number } = {},
): Promise<number> {
  const before = options.before ?? new Date();
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 1000, 10_000));

  const { rowCount } = await db.query(
    `DELETE FROM safetrust.mpp_store
      WHERE expires_at IS NOT NULL
        AND expires_at <= $1
        AND key IN (
        SELECT key
          FROM safetrust.mpp_store
         WHERE expires_at IS NOT NULL
           AND expires_at <= $1
         ORDER BY expires_at ASC
         LIMIT $2
      )`,
    [before, batchSize],
  );

  return rowCount ?? 0;
}
