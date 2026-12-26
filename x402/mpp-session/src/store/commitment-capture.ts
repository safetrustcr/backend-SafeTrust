import { AsyncLocalStorage } from 'node:async_hooks'
import {
  type AtomicStore,
  type Change,
  type CumulativeRecord,
  CHANNEL_STORE_PREFIX,
  readCumulative,
} from './types'

/** The voucher a request carries, set by the gateway for the duration of verify. */
export interface VoucherContext {
  channel: string
  /** Cumulative commitment amount, base units, exactly as the credential sent it. */
  amount: string
  /** Hex ed25519 signature over that commitment. */
  signature: string
  /** Filled in by the store when the voucher is accepted. */
  accepted?: { previousAmount: string; amount: string; acceptedAt: string }
}

const voucherContext = new AsyncLocalStorage<VoucherContext>()

/** Runs `fn` with the request's voucher visible to the capturing store. */
export function runWithVoucher<T>(context: VoucherContext, fn: () => T): T {
  return voucherContext.run(context, fn)
}

const CUMULATIVE_PREFIX = `${CHANNEL_STORE_PREFIX}:cumulative:`

export class CommitmentCaptureError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CommitmentCaptureError'
  }
}

/**
 * Wraps an atomic store so the signature of the highest commitment is saved in
 * the same atomic write as its amount.
 *
 * `@stellar/mpp` stores only the cumulative amount, but closing a channel needs
 * the amount and its signature. When the library writes a new cumulative, this
 * wrapper adds the signature of the voucher being verified to the same value.
 * Both are committed together or not at all, so a restart never leaves an
 * amount without the signature that proves it.
 *
 * A cumulative write that does not match the request's voucher is refused,
 * which fails the payment instead of accepting money that could not be claimed.
 */
export function withCommitmentCapture(store: AtomicStore): AtomicStore {
  return {
    get: (key) => store.get(key),
    delete: (key) => store.delete(key),

    async put(key, value) {
      // The library only puts a cumulative to roll back a request-initiated
      // close, which this service never allows. Refuse anything unsigned,
      // except closer-written settling tombstones.
      const rec = readCumulative(value)
      if (key.startsWith(CUMULATIVE_PREFIX) && !rec?.signature && !rec?.settling) {
        throw new CommitmentCaptureError('Refusing to store a cumulative amount without its signature')
      }
      await store.put(key, value)
    },

    update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>): Promise<result> {
      if (!key.startsWith(CUMULATIVE_PREFIX)) return store.update(key, fn)
      const channel = key.slice(CUMULATIVE_PREFIX.length)
      const voucher = voucherContext.getStore()

      return store.update(key, (current) => {
        const change = fn(current)
        if (change.op !== 'set') return change

        const next = readCumulative(change.value)
        if (!next) throw new CommitmentCaptureError('Unexpected cumulative value shape')
        // Writes that already carry a signature (the close job) pass through,
        // as do closer-written settling tombstones.
        if (next.signature) return change
        if (next.settling) return change

        const previous = readCumulative(current)
        if (!voucher || voucher.channel !== channel || voucher.amount !== next.amount) {
          throw new CommitmentCaptureError(
            'Cumulative amount does not match the voucher being verified; refusing to accept it'
          )
        }
        if (previous && BigInt(next.amount) <= BigInt(previous.amount)) {
          throw new CommitmentCaptureError('Cumulative amount must increase')
        }

        const acceptedAt = new Date().toISOString()
        const previousAmount = previous?.amount ?? '0'
        const value: CumulativeRecord = {
          ...next,
          signature: voucher.signature,
          previousAmount,
          acceptedAt,
        }
        // Reported back to the gateway after commit. `fn` may run again on a
        // retried transaction; the last run is the one that committed.
        voucher.accepted = { previousAmount, amount: next.amount, acceptedAt }
        return { op: 'set', value, result: change.result }
      })
    },
  }
}
