import type { Pool, PoolClient } from 'pg'
import type { AtomicStore, Change } from './types'

/** Serialisation failure and deadlock: safe to retry the whole transaction. */
const RETRYABLE_SQLSTATES = new Set(['40001', '40P01'])
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

export interface PostgresStoreOptions {
  pool: Pool
  schema?: string
  table?: string
  maxAttempts?: number
}

function sqlState(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

/**
 * PostgreSQL `AtomicStore` for the channel intent.
 *
 * `update()` runs its read-modify-write in one transaction after taking a
 * transaction-scoped advisory lock on the key. Concurrent updates of the same
 * channel are serialised across every process, so two parallel requests can
 * never both see the same cumulative amount and both be accepted.
 *
 * It follows the same contract as the store in #928 (`x402/mpp-store-postgres`);
 * once that lands, `withCommitmentCapture` can wrap it instead.
 */
export function createPostgresStore(options: PostgresStoreOptions): AtomicStore {
  const schema = options.schema ?? 'safetrust'
  const table = options.table ?? 'mpp_session_store'
  if (!SAFE_IDENTIFIER.test(schema) || !SAFE_IDENTIFIER.test(table)) {
    throw new Error(`Invalid store identifier ${schema}.${table}`)
  }
  const target = `${schema}.${table}`
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5)
  const { pool } = options

  const read = async (db: Pool | PoolClient, key: string): Promise<unknown | null> => {
    const { rows } = await db.query<{ value: unknown }>(`SELECT value FROM ${target} WHERE key = $1`, [key])
    return rows[0]?.value ?? null
  }

  const write = async (db: Pool | PoolClient, key: string, value: unknown): Promise<void> => {
    await db.query(
      `INSERT INTO ${target} (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value)]
    )
  }

  return {
    get: (key) => read(pool, key),
    put: (key, value) => write(pool, key, value),
    async delete(key) {
      await pool.query(`DELETE FROM ${target} WHERE key = $1`, [key])
    },

    async update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>): Promise<result> {
      for (let attempt = 1; ; attempt += 1) {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
          const change = fn(await read(client, key))
          if (change.op === 'set') await write(client, key, change.value)
          else if (change.op === 'delete') await client.query(`DELETE FROM ${target} WHERE key = $1`, [key])
          await client.query('COMMIT')
          return change.result
        } catch (error) {
          await client.query('ROLLBACK').catch(() => undefined)
          if (RETRYABLE_SQLSTATES.has(sqlState(error) ?? '') && attempt < maxAttempts) continue
          throw error
        } finally {
          client.release()
        }
      }
    },
  }
}
