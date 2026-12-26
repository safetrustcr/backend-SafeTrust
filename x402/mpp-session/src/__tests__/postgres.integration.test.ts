/**
 * Runs against a real, disposable PostgreSQL database:
 *
 *   MPP_SESSION_TEST_DATABASE_URL=postgres://user:pass@localhost:5432/mpp_session_test npm run test:integration
 *
 * The suite applies the migration, uses two separate pools to stand in for two
 * service instances, and rolls the migration back at the end. Skipped when the
 * variable is unset.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Pool } from 'pg'
import { createChannelCloser } from '../closer'
import { createChannelRegistry } from '../registry'
import { runWithVoucher, withCommitmentCapture } from '../store/commitment-capture'
import { createPostgresStore } from '../store/postgres-store'
import { type AtomicStore, cumulativeKey, paymentOutboxPrefix, readCumulative } from '../store/types'
import { CHANNEL, fakeChain, memoryLogger, onChain, testConfig } from './helpers'

const url = process.env.MPP_SESSION_TEST_DATABASE_URL
const describeDb = url ? describe : describe.skip
const migration = (file: string) =>
  readFileSync(join(__dirname, '../../../../migrations/safetrust/1796700000001_mpp_session_channels', file), 'utf8')

const config = testConfig()
const PRICE = 50_000n
const sig = (n: number) => n.toString(16).padStart(128, '0')

/** The library's voucher write: commitment must cover previous + price. */
function accept(store: AtomicStore, commitment: bigint, signature: string) {
  return runWithVoucher({ channel: CHANNEL, amount: commitment.toString(), signature }, () =>
    store.update(cumulativeKey(CHANNEL), (current) => {
      const previous = BigInt(readCumulative(current)?.amount ?? '0')
      if (commitment < previous + PRICE) return { op: 'noop' as const, result: false }
      return { op: 'set' as const, value: { amount: commitment.toString() }, result: true }
    })
  )
}

describeDb('PostgreSQL store and registry', () => {
  let poolA: Pool
  let poolB: Pool

  beforeAll(async () => {
    poolA = new Pool({ connectionString: url, max: 20 })
    poolB = new Pool({ connectionString: url, max: 20 })
    await poolA.query('CREATE SCHEMA IF NOT EXISTS safetrust')
    await poolA.query(migration('down.sql'))
    await poolA.query(migration('up.sql'))
    // Re-applying must be harmless.
    await poolA.query(migration('up.sql'))
  })

  afterAll(async () => {
    await poolA?.query(migration('down.sql'))
    await poolA?.end()
    await poolB?.end()
  })

  beforeEach(async () => {
    await poolA.query('TRUNCATE safetrust.mpp_session_payments, safetrust.mpp_session_store')
    await poolA.query('DELETE FROM safetrust.mpp_session_channels')
  })

  it('accepts exactly one of many parallel vouchers for the same amount, across instances', async () => {
    const storeA = withCommitmentCapture(createPostgresStore({ pool: poolA }))
    const storeB = withCommitmentCapture(createPostgresStore({ pool: poolB }))
    // 40 requests all computed from the same stale cumulative (0).
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => accept(i % 2 ? storeA : storeB, PRICE, sig(i + 1)))
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    const record = readCumulative(await storeA.get(cumulativeKey(CHANNEL)))
    expect(record?.amount).toBe(PRICE.toString())
    expect(record?.signature).toMatch(/^[0-9a-f]{128}$/)
  })

  it('never lowers the cumulative and always keeps the signature of the highest amount', async () => {
    const storeA = withCommitmentCapture(createPostgresStore({ pool: poolA }))
    const storeB = withCommitmentCapture(createPostgresStore({ pool: poolB }))
    const amounts = Array.from({ length: 30 }, (_, i) => BigInt(i + 1) * PRICE)
    // Fire them in a scrambled order from two instances at once.
    const order = [...amounts].sort(() => Math.random() - 0.5)
    await Promise.all(order.map((amount, i) => accept(i % 2 ? storeA : storeB, amount, sig(Number(amount)))))
    const record = readCumulative(await storeB.get(cumulativeKey(CHANNEL)))
    const highestAccepted = BigInt(record?.amount ?? '0')
    expect(record?.signature).toBe(sig(Number(highestAccepted)))
    // Whatever was accepted last, nothing lower can be accepted any more.
    expect(await accept(storeA, highestAccepted, sig(1))).toBe(false)
    expect(await accept(storeA, highestAccepted - PRICE, sig(1))).toBe(false)
  })

  it('keeps the latest commitment across a restart, and the channel can still be closed', async () => {
    const before = withCommitmentCapture(createPostgresStore({ pool: poolA }))
    // Registered while open; the funder starts a refund later, before the restart.
    const chain = fakeChain(onChain(config))
    const registryBefore = createChannelRegistry({ pool: poolA, chain, config })
    await registryBefore.register(CHANNEL)
    for (let i = 1; i <= 10; i += 1) {
      expect(await accept(before, BigInt(i) * PRICE, sig(i))).toBe(true)
      await registryBefore.recordPayment({
        channel: CHANNEL,
        challengeId: `challenge-${i}`,
        amount: PRICE,
        cumulativeAmount: BigInt(i) * PRICE,
        resource: 'GET /mpp/session/v1/ping',
      })
    }

    chain.state.closeEffectiveAtLedger = 1500

    // "Restart": a brand-new pool, store, registry and closer.
    const fresh = new Pool({ connectionString: url })
    try {
      const after = withCommitmentCapture(createPostgresStore({ pool: fresh }))
      expect(readCumulative(await after.get(cumulativeKey(CHANNEL)))).toMatchObject({
        amount: (10n * PRICE).toString(),
        signature: sig(10),
      })
      const registryAfter = createChannelRegistry({ pool: fresh, chain, config })
      const closer = createChannelCloser({
        config,
        registry: registryAfter,
        store: after,
        chain,
        logger: memoryLogger(),
        poll: { attempts: 2, delayMs: 0 },
      })
      const [outcome] = await closer.runOnce()
      expect(outcome).toMatchObject({ outcome: 'closed', amount: 10n * PRICE })
      expect(chain.sent).toEqual([expect.stringMatching(new RegExp(`-${10n * PRICE}$`))])

      const row = await registryAfter.get(CHANNEL)
      expect(row).toMatchObject({ status: 'closed', close_reason: 'refund_started', close_amount: (10n * PRICE).toString() })
      expect(row?.close_tx_hash).toMatch(/^[0-9a-f]{64}$/)
      // The amount received on-chain equals the sum of the paid requests.
      expect(await registryAfter.paymentTotals(CHANNEL)).toEqual({ count: 10, total: 10n * PRICE })
      expect(chain.state.withdrawn).toBe(10n * PRICE)

      // The record is frozen: @stellar/mpp refuses vouchers while `settling`
      // is set, and the gateway refuses channels that are not open.
      expect(readCumulative(await after.get(cumulativeKey(CHANNEL)))).toMatchObject({
        settling: true,
        signature: sig(10),
      })
    } finally {
      await fresh.end()
    }
  })

  it('registers a channel once, even when registered in parallel', async () => {
    const chain = fakeChain(onChain(config))
    const registryA = createChannelRegistry({ pool: poolA, chain, config })
    const registryB = createChannelRegistry({ pool: poolB, chain, config })
    const results = await Promise.all([registryA.register(CHANNEL), registryB.register(CHANNEL), registryA.register(CHANNEL)])
    expect(results.filter((result) => result.created)).toHaveLength(1)
    const row = await registryA.get(CHANNEL)
    expect(row).toMatchObject({ status: 'open', commitment_key: chain.state.commitmentKey, wasm_hash: chain.state.wasmHash })
  })

  it('lets only one worker close a channel at a time', async () => {
    const chain = fakeChain(onChain(config))
    const registryA = createChannelRegistry({ pool: poolA, chain, config })
    const registryB = createChannelRegistry({ pool: poolB, chain, config })
    await registryA.register(CHANNEL)
    let releaseFirst: () => void = () => undefined
    let firstReady: () => void = () => undefined
    const firstReadyPromise = new Promise<void>((resolve) => {
      firstReady = resolve
    })
    const first = registryA.withCloseLock(CHANNEL, () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve('a')
        firstReady()
      })
    )
    await firstReadyPromise
    try {
      await expect(registryB.withCloseLock(CHANNEL, async () => 'b')).resolves.toEqual({ acquired: false })
      releaseFirst()
      await expect(first).resolves.toEqual({ acquired: true, result: 'a' })
      await expect(registryB.withCloseLock(CHANNEL, async () => 'b')).resolves.toEqual({ acquired: true, result: 'b' })
    } finally {
      releaseFirst()
    }
  })

  it('records each challenge once', async () => {
    const chain = fakeChain(onChain(config))
    const registry = createChannelRegistry({ pool: poolA, chain, config })
    await registry.register(CHANNEL)
    const payment = { channel: CHANNEL, challengeId: 'same', amount: PRICE, cumulativeAmount: PRICE, resource: 'GET /x' }
    await Promise.all([registry.recordPayment(payment), registry.recordPayment(payment)])
    expect(await registry.paymentTotals(CHANNEL)).toEqual({ count: 1, total: PRICE })
  })

  it('replays payments left in the outbox exactly once', async () => {
    const registry = createChannelRegistry({ pool: poolA, chain: fakeChain(onChain(config)), config })
    await registry.register(CHANNEL)
    const store = createPostgresStore({ pool: poolA })
    const key = `${paymentOutboxPrefix(CHANNEL)}lost`
    await store.put(key, {
      channel: CHANNEL,
      challengeId: 'lost',
      amount: PRICE.toString(),
      cumulativeAmount: PRICE.toString(),
      resource: 'GET /x',
      createdAt: '2026-12-22T00:00:00.000Z',
    })
    expect(await registry.paymentTotals(CHANNEL)).toEqual({ count: 1, total: PRICE })
    expect(await registry.paymentTotals(CHANNEL)).toEqual({ count: 1, total: PRICE })
    expect(await store.get(key)).toBeNull()
  })
})
