import { closeReasonFor, createChannelCloser } from '../closer'
import { assertChannelAcceptable, ChannelRejectedError } from '../registry'
import { runWithVoucher, withCommitmentCapture } from '../store/commitment-capture'
import { closedKey, cumulativeKey, readCumulative } from '../store/types'
import {
  CHANNEL,
  channelRow,
  closingKeypair,
  fakeChain,
  memoryLogger,
  memoryRegistry,
  memoryStore,
  onChain,
  testConfig,
} from './helpers'

const config = testConfig()
const SIG = 'cd'.repeat(64)

async function pay(store: ReturnType<typeof withCommitmentCapture>, amount: bigint, acceptedAt?: string) {
  await runWithVoucher({ channel: CHANNEL, amount: amount.toString(), signature: SIG }, () =>
    store.update(cumulativeKey(CHANNEL), () => ({ op: 'set', value: { amount: amount.toString() }, result: true }))
  )
  if (acceptedAt) {
    const record = readCumulative(await store.get(cumulativeKey(CHANNEL)))
    await store.put(cumulativeKey(CHANNEL), { ...record, acceptedAt })
  }
}

function setup(options: { now?: Date; chainOverrides?: Parameters<typeof onChain>[1] } = {}) {
  const store = withCommitmentCapture(memoryStore())
  const registry = memoryRegistry([channelRow(config)])
  const chain = fakeChain(onChain(config, options.chainOverrides))
  const logger = memoryLogger()
  const closer = createChannelCloser({
    config,
    registry,
    store,
    chain,
    logger,
    now: () => options.now ?? new Date('2026-12-18T10:30:00Z'),
    poll: { attempts: 2, delayMs: 0 },
  })
  return { store, registry, chain, logger, closer }
}

describe('assertChannelAcceptable', () => {
  const reject = (overrides: Parameters<typeof onChain>[1]) => {
    try {
      assertChannelAcceptable(onChain(config, overrides), config)
      return null
    } catch (error) {
      return (error as ChannelRejectedError).code
    }
  }

  it('accepts a channel that matches every requirement', () => {
    expect(reject({})).toBeNull()
  })

  it.each([
    [{ wasmHash: 'b'.repeat(64) }, 'wasm_not_allowed'],
    [{ to: `${closingKeypair.publicKey().slice(0, -1)}${closingKeypair.publicKey().endsWith('A') ? 'B' : 'A'}` }, 'wrong_recipient'],
    [{ token: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC' }, 'wrong_asset'],
    [{ commitmentKey: 'not-a-key' }, 'invalid_channel'],
    [{ refundWaitingPeriod: 99 }, 'refund_period_too_short'],
    [{ closeEffectiveAtLedger: 1200 }, 'closing'],
    [{ withdrawn: 1n }, 'already_withdrawn'],
    [{ balance: 499_999n }, 'insufficient_balance'],
  ] as const)('rejects %j as %s', (overrides, code) => {
    expect(reject(overrides)).toBe(code)
  })
})

describe('closeReasonFor', () => {
  const registeredAt = new Date('2026-12-18T10:00:00Z')
  const base = { config, registeredAt }

  it('closes at once when the funder starts a refund', () => {
    expect(
      closeReasonFor({ ...base, onChain: onChain(config, { closeEffectiveAtLedger: 2000 }), record: null, now: registeredAt })
    ).toBe('refund_started')
  })

  it('closes when the unspent balance is nearly gone', () => {
    const record = { amount: '950000', acceptedAt: registeredAt.toISOString() }
    expect(closeReasonFor({ ...base, onChain: onChain(config), record, now: registeredAt })).toBe('near_empty')
  })

  it('closes when idle, and keeps an active channel open', () => {
    const record = { amount: '50000', acceptedAt: '2026-12-18T10:20:00Z' }
    expect(closeReasonFor({ ...base, onChain: onChain(config), record, now: new Date('2026-12-18T11:19:00Z') })).toBeNull()
    expect(closeReasonFor({ ...base, onChain: onChain(config), record, now: new Date('2026-12-18T11:20:00Z') })).toBe('idle')
  })
})

describe('channel closer', () => {
  it('keeps an active channel open', async () => {
    const { store, closer, chain } = setup()
    await pay(store, 50_000n, '2026-12-18T10:29:00Z')
    expect(await closer.runOnce()).toEqual([{ channel: CHANNEL, outcome: 'kept_open' }])
    expect(chain.sent).toHaveLength(0)
  })

  it('closes with the highest commitment, stores the hash first, and freezes the channel', async () => {
    const { store, closer, chain, registry } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    await pay(store, 50_000n)
    await pay(store, 500_000n)

    const [outcome] = await closer.runOnce()
    expect(outcome).toMatchObject({ outcome: 'closed', amount: 500_000n })
    expect(chain.sent).toEqual([expect.stringMatching(/-500000$/)])

    const row = registry.rows.get(CHANNEL)
    expect(row).toMatchObject({ status: 'closed', close_reason: 'refund_started', close_amount: '500000', close_attempts: 1 })
    expect(row?.close_tx_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(readCumulative(await store.get(cumulativeKey(CHANNEL)))).toMatchObject({ settling: true, signature: SIG })
    expect(await store.get(closedKey(CHANNEL))).toMatchObject({ amount: '500000', txHash: row?.close_tx_hash })
  })

  it('is safe to retry after a crash right after broadcast', async () => {
    const { store, closer, chain, registry } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    await pay(store, 300_000n)
    chain.failNextSend = true

    expect((await closer.runOnce())[0]).toMatchObject({ outcome: 'error' })
    const hash = registry.rows.get(CHANNEL)?.close_tx_hash
    expect(registry.rows.get(CHANNEL)).toMatchObject({ status: 'closing' })
    expect(hash).toBeTruthy()

    // The close landed despite the error: the retry sees it and sends nothing.
    expect((await closer.runOnce())[0]).toMatchObject({ outcome: 'closed', amount: 300_000n, hash })
    expect(chain.sent).toHaveLength(1)
    expect(registry.rows.get(CHANNEL)).toMatchObject({ status: 'closed', close_tx_hash: hash })
  })

  it('resubmits the same envelope while it is still valid, and rebuilds after it failed', async () => {
    const { store, closer, chain, registry } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    await pay(store, 200_000n)

    chain.landAs = 'NOT_FOUND'
    const pending = await closer.closeNow(channelRow(config), 'operator')
    expect(pending).toMatchObject({ outcome: 'pending' })
    const firstEnvelope = chain.sent[0]

    // Next run: still not found and still valid -> identical envelope again.
    expect((await closer.runOnce())[0]).toMatchObject({ outcome: 'pending' })
    expect(chain.sent).toEqual([firstEnvelope, firstEnvelope])

    // It failed on-chain: a fresh transaction is built and lands.
    const firstHash = registry.rows.get(CHANNEL)?.close_tx_hash as string
    chain.statuses.set(firstHash, 'FAILED')
    chain.landAs = 'SUCCESS'
    const done = await closer.runOnce()
    expect(done[0]).toMatchObject({ outcome: 'closed', amount: 200_000n })
    expect(registry.rows.get(CHANNEL)?.close_tx_hash).not.toBe(firstHash)
    expect(registry.rows.get(CHANNEL)?.close_attempts).toBe(2)
  })

  it('closes a channel with no payments without a transaction', async () => {
    const { closer, chain, registry } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    expect((await closer.runOnce())[0]).toMatchObject({ outcome: 'closed', amount: 0n, hash: null })
    expect(chain.sent).toHaveLength(0)
    expect(registry.rows.get(CHANNEL)).toMatchObject({ status: 'closed', close_amount: '0' })
  })

  it('refuses to sign for a contract whose code changed', async () => {
    const { store, closer, chain, registry } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    await pay(store, 100_000n)
    chain.state = { ...chain.state, wasmHash: 'f'.repeat(64) }
    expect((await closer.runOnce())[0]).toMatchObject({ outcome: 'error', error: expect.stringMatching(/code changed/) })
    expect(chain.sent).toHaveLength(0)
    expect(registry.rows.get(CHANNEL)?.close_last_error).toMatch(/code changed/)
  })

  it('reconciles the closed amount with the recorded payments', async () => {
    const { store, closer, registry, logger } = setup({ chainOverrides: { closeEffectiveAtLedger: 1500 } })
    let cumulative = 0n
    for (let i = 0; i < 10; i += 1) {
      cumulative += 50_000n
      await pay(store, cumulative)
      await registry.recordPayment({ channel: CHANNEL, challengeId: `c${i}`, amount: 50_000n, cumulativeAmount: cumulative, resource: 'GET /x' })
    }
    await closer.runOnce()
    const closed = logger.lines.find((line) => line.message === 'mpp_session.channel_closed')
    expect(closed?.fields).toMatchObject({ amount: 500_000n, payments: 10, paymentsTotal: 500_000n, reconciled: true })
  })

  it('skips a channel another worker is closing', async () => {
    const { closer, registry } = setup()
    const inner = registry.withCloseLock(CHANNEL, () => closer.runOnce())
    await expect(inner).resolves.toMatchObject({ acquired: true, result: [{ outcome: 'skipped_locked' }] })
  })
})
