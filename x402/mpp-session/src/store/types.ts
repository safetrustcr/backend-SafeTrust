/**
 * Structural copy of mppx's `Store.AtomicStore` contract, so this package's
 * store code does not depend on the ESM-only `mppx` module at runtime.
 * `@stellar/mpp`'s `stellar.channel` accepts any object of this shape.
 */
export type Change<value, result> =
  | { op: 'noop'; result: result }
  | { op: 'set'; value: value; result: result }
  | { op: 'delete'; result: result }

export interface AtomicStore {
  get(key: string): Promise<unknown | null>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  /**
   * Linearizable compare-and-set: `fn` sees the latest committed value and its
   * change commits (or aborts) as one step, even across processes.
   */
  update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>): Promise<result>
}

/** Key prefix `@stellar/mpp` uses for channel state (see its Channel.js). */
export const CHANNEL_STORE_PREFIX = 'stellar:channel'

export const cumulativeKey = (channel: string): string => `${CHANNEL_STORE_PREFIX}:cumulative:${channel}`
export const closedKey = (channel: string): string => `${CHANNEL_STORE_PREFIX}:closed:${channel}`
export const settlingKey = (channel: string): string => `${CHANNEL_STORE_PREFIX}:settling:${channel}`

/**
 * The cumulative record for one channel. `@stellar/mpp` reads `amount` and
 * `settling`; this package adds the signature of the commitment for `amount`,
 * which is what the closing transaction needs.
 */
export interface CumulativeRecord {
  /** Highest accepted cumulative commitment, in base units. */
  amount: string
  /** Hex ed25519 signature over the commitment for `amount`. */
  signature?: string
  /** Cumulative amount before the latest voucher, in base units. */
  previousAmount?: string
  /** When the latest voucher was accepted (ISO 8601). */
  acceptedAt?: string
  /** Set when a close starts: no further vouchers are accepted. */
  settling?: boolean
  settlingAmount?: string
}

export function readCumulative(value: unknown): CumulativeRecord | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (typeof record.amount !== 'string') return null
  return record as unknown as CumulativeRecord
}

/** Payment rows that could not be written; `paymentTotals` replays them. */
export const paymentOutboxPrefix = (channel: string): string => `stellar:channel:payment-outbox:${channel}:`
