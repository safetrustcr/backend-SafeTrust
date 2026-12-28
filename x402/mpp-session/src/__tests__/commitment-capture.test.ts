import { Store } from 'mppx/server'
import { runWithVoucher, withCommitmentCapture, type VoucherContext } from '../store/commitment-capture'
import { type AtomicStore, cumulativeKey, readCumulative } from '../store/types'
import { CHANNEL } from './helpers'

const SIG_A = 'aa'.repeat(64)
const SIG_B = 'bb'.repeat(64)

/** The write `@stellar/mpp` performs when it accepts a voucher (see its Channel.js). */
function libraryAccept(store: AtomicStore, commitment: bigint, requested: bigint) {
  return store.update(cumulativeKey(CHANNEL), (current) => {
    const previous = BigInt(readCumulative(current)?.amount ?? '0')
    if (commitment < previous + requested) {
      return { op: 'noop' as const, result: { success: false } }
    }
    return { op: 'set' as const, value: { amount: commitment.toString() }, result: { success: true } }
  })
}

describe('withCommitmentCapture', () => {
  // The real mppx memory store, the reference AtomicStore implementation.
  const make = () => withCommitmentCapture(Store.memory() as unknown as AtomicStore)

  it('saves the signature in the same write as the amount', async () => {
    const store = make()
    const voucher: VoucherContext = { channel: CHANNEL, amount: '50000', signature: SIG_A }
    await expect(runWithVoucher(voucher, () => libraryAccept(store, 50_000n, 50_000n))).resolves.toEqual({ success: true })

    const record = readCumulative(await store.get(cumulativeKey(CHANNEL)))
    expect(record).toMatchObject({ amount: '50000', signature: SIG_A, previousAmount: '0' })
    expect(voucher.accepted).toMatchObject({ amount: '50000', previousAmount: '0' })
  })

  it('keeps the highest amount with its own signature', async () => {
    const store = make()
    await runWithVoucher({ channel: CHANNEL, amount: '50000', signature: SIG_A }, () => libraryAccept(store, 50_000n, 50_000n))
    await runWithVoucher({ channel: CHANNEL, amount: '100000', signature: SIG_B }, () =>
      libraryAccept(store, 100_000n, 50_000n)
    )
    expect(readCumulative(await store.get(cumulativeKey(CHANNEL)))).toMatchObject({
      amount: '100000',
      signature: SIG_B,
      previousAmount: '50000',
    })
  })

  it('refuses a cumulative write that does not match the voucher being verified', async () => {
    const store = make()
    await expect(libraryAccept(store, 50_000n, 50_000n)).rejects.toThrow(/does not match the voucher/)
    await expect(
      runWithVoucher({ channel: CHANNEL, amount: '60000', signature: SIG_A }, () => libraryAccept(store, 50_000n, 50_000n))
    ).rejects.toThrow(/does not match the voucher/)
    await expect(
      runWithVoucher({ channel: 'COTHER', amount: '50000', signature: SIG_A }, () => libraryAccept(store, 50_000n, 50_000n))
    ).rejects.toThrow(/does not match the voucher/)
    expect(await store.get(cumulativeKey(CHANNEL))).toBeNull()
  })

  it('leaves the stored commitment untouched when the library rejects one', async () => {
    const store = make()
    await runWithVoucher({ channel: CHANNEL, amount: '100000', signature: SIG_A }, () =>
      libraryAccept(store, 100_000n, 50_000n)
    )
    const lower = { channel: CHANNEL, amount: '60000', signature: SIG_B }
    await expect(runWithVoucher(lower, () => libraryAccept(store, 60_000n, 50_000n))).resolves.toEqual({ success: false })
    expect(lower).not.toHaveProperty('accepted')
    expect(readCumulative(await store.get(cumulativeKey(CHANNEL)))).toMatchObject({ amount: '100000', signature: SIG_A })
  })

  it('passes other keys through and refuses unsigned cumulative puts', async () => {
    const store = make()
    await expect(
      store.update('stellar:channel:challenge:abc', () => ({ op: 'set', value: { state: 'pending' }, result: 'claimed' }))
    ).resolves.toBe('claimed')
    expect(await store.get('stellar:channel:challenge:abc')).toEqual({ state: 'pending' })
    await expect(store.put(cumulativeKey(CHANNEL), { amount: '1' })).rejects.toThrow(/without its signature/)
  })

  it('lets already-signed writes (the close job freezing a channel) through', async () => {
    const store = make()
    await runWithVoucher({ channel: CHANNEL, amount: '50000', signature: SIG_A }, () => libraryAccept(store, 50_000n, 50_000n))
    await store.update(cumulativeKey(CHANNEL), (current) => ({
      op: 'set',
      value: { ...(current as object), settling: true },
      result: null,
    }))
    expect(readCumulative(await store.get(cumulativeKey(CHANNEL)))).toMatchObject({
      amount: '50000',
      signature: SIG_A,
      settling: true,
    })
  })
})
