import type { ChainClient, ChannelOnChain } from './chain'
import type { SessionConfig } from './config'
import type { Logger } from './logger'
import type { ChannelRegistry, ChannelRow, CloseReason } from './registry'
import { type AtomicStore, type CumulativeRecord, closedKey, cumulativeKey, readCumulative } from './store/types'

export type CloseOutcome =
  | { channel: string; outcome: 'kept_open' }
  | { channel: string; outcome: 'skipped_locked' }
  | { channel: string; outcome: 'closed'; amount: bigint; hash: string | null }
  | { channel: string; outcome: 'pending'; hash: string }
  | { channel: string; outcome: 'error'; error: string }

/** Decides whether an open channel should be closed now, and why. */
export function closeReasonFor(input: {
  config: SessionConfig
  onChain: ChannelOnChain
  record: CumulativeRecord | null
  registeredAt: Date
  now: Date
}): CloseReason | null {
  const { config, onChain, record, registeredAt, now } = input
  // The funder called close_start: settle before the refund window opens.
  if (onChain.closeEffectiveAtLedger !== null) return 'refund_started'
  const spent = BigInt(record?.amount ?? '0')
  if (onChain.balance - spent < config.nearEmptyThreshold) return 'near_empty'
  const lastActivity = record?.acceptedAt ? new Date(record.acceptedAt) : registeredAt
  if (now.getTime() - lastActivity.getTime() >= config.idleCloseMs) return 'idle'
  return null
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Closes channels that are idle, nearly empty, or whose funder started a refund.
 *
 * Retry-safe by construction:
 * 1. The cumulative record is frozen (`settling`) in one atomic update, so no
 *    voucher can be accepted after the amount we close with is chosen.
 * 2. The on-chain `withdrawn` amount is checked first: if the close already
 *    landed (for example the process died after broadcasting), it is recorded
 *    instead of being sent again.
 * 3. The signed transaction's hash is stored before broadcast. A retry looks
 *    that hash up, and only builds a new transaction once the old one has
 *    failed or can no longer be included (its time bounds expired).
 * Paying out twice is impossible anyway: the contract pays `amount - withdrawn`.
 */
export function createChannelCloser(deps: {
  config: SessionConfig
  registry: ChannelRegistry
  store: AtomicStore
  chain: ChainClient
  logger: Logger
  now?: () => Date
  /** How long to wait for a broadcast close to land before leaving it to the next run. */
  poll?: { attempts: number; delayMs: number }
}) {
  const { config, registry, store, chain, logger } = deps
  const now = deps.now ?? (() => new Date())
  const poll = deps.poll ?? { attempts: 20, delayMs: 1500 }

  /** Freezes the channel's cumulative record and returns the amount/signature to close with. */
  async function freeze(channel: string): Promise<CumulativeRecord | null> {
    return store.update(cumulativeKey(channel), (current) => {
      const record = readCumulative(current)
      if (!record) {
        const tombstone: CumulativeRecord = { amount: '0', settling: true, settlingAmount: '0' }
        return { op: 'set', value: tombstone, result: null }
      }
      if (record.settling) return { op: 'noop', result: record }
      const frozen: CumulativeRecord = { ...record, settling: true, settlingAmount: record.amount }
      return { op: 'set', value: frozen, result: frozen }
    })
  }

  async function finish(row: ChannelRow, amount: bigint, hash: string | null): Promise<CloseOutcome> {
    await registry.markClosed(row.channel_address, { amount, hash })
    await store.put(closedKey(row.channel_address), {
      closedAt: now().toISOString(),
      txHash: hash,
      amount: amount.toString(),
    })
    const totals = await registry.paymentTotals(row.channel_address)
    logger.info('mpp_session.channel_closed', {
      channel: row.channel_address,
      reason: row.close_reason,
      amount,
      txHash: hash,
      payments: totals.count,
      paymentsTotal: totals.total,
      // Should always match: each payment row is the increase it added.
      reconciled: totals.total === amount,
    })
    return { channel: row.channel_address, outcome: 'closed', amount, hash }
  }

  async function close(row: ChannelRow, reason: CloseReason): Promise<CloseOutcome> {
    const channel = row.channel_address
    await registry.markClosing(channel, reason)
    const current = (await registry.get(channel)) ?? row

    const record = await freeze(channel)
    const amount = BigInt(record?.amount ?? '0')
    if (amount === 0n || !record?.signature) {
      // Nothing was paid: no commitment to close with. The funder keeps the
      // whole deposit and can reclaim it with close_start + refund.
      return finish(current, 0n, null)
    }

    const onChain = await chain.readChannel(channel)
    if (onChain.withdrawn >= amount) {
      return finish(current, amount, current.close_tx_hash)
    }
    if (!config.allowedWasmHashes.includes(onChain.wasmHash)) {
      throw new Error('Channel contract code changed; refusing to sign a close for it')
    }

    if (current.close_tx_hash && current.close_tx_envelope) {
      const status = await chain.getCloseStatus(current.close_tx_hash)
      if (status === 'SUCCESS') return finish(current, amount, current.close_tx_hash)
      const stillValid = current.close_tx_expires_at !== null && now() < current.close_tx_expires_at
      if (status === 'NOT_FOUND' && stillValid) {
        // Possibly still in flight. Re-sending the identical envelope is safe:
        // the network deduplicates it, and it can only ever land once.
        await chain.sendClose(current.close_tx_envelope)
        return { channel, outcome: 'pending', hash: current.close_tx_hash }
      }
      // FAILED, or expired without landing: build a fresh transaction below.
    }

    const prepared = await chain.prepareClose({ channel, amount, signature: record.signature })
    await registry.recordCloseAttempt(channel, {
      amount,
      hash: prepared.hash,
      envelopeXdr: prepared.envelopeXdr,
      expiresAt: prepared.expiresAt,
    })
    logger.info('mpp_session.close_submitted', { channel, reason, amount, txHash: prepared.hash })
    await chain.sendClose(prepared.envelopeXdr)

    for (let attempt = 0; attempt < poll.attempts; attempt += 1) {
      const status = await chain.getCloseStatus(prepared.hash)
      if (status === 'SUCCESS') return finish(current, amount, prepared.hash)
      if (status === 'FAILED') throw new Error(`Close transaction ${prepared.hash} failed`)
      await new Promise((resolve) => setTimeout(resolve, poll.delayMs))
    }
    return { channel, outcome: 'pending', hash: prepared.hash }
  }

  async function processChannel(row: ChannelRow, force?: CloseReason): Promise<CloseOutcome> {
    const channel = row.channel_address
    const locked = await registry.withCloseLock(channel, async (): Promise<CloseOutcome> => {
      try {
        // Re-read under the lock: another worker may have just closed it.
        const fresh = await registry.get(channel)
        if (!fresh || fresh.status === 'closed') return { channel, outcome: 'kept_open' }
        if (fresh.status === 'closing') return await close(fresh, fresh.close_reason ?? force ?? 'operator')

        let reason: CloseReason | null = force ?? null
        if (!reason) {
          const onChain = await chain.readChannel(channel)
          const record = readCumulative(await store.get(cumulativeKey(channel)))
          reason = closeReasonFor({ config, onChain, record, registeredAt: fresh.registered_at, now: now() })
        }
        if (!reason) return { channel, outcome: 'kept_open' }
        return await close(fresh, reason)
      } catch (error) {
        const message = errorMessage(error)
        await registry.recordCloseError(channel, message).catch(() => undefined)
        logger.error('mpp_session.close_failed', { channel, error: message })
        return { channel, outcome: 'error', error: message }
      }
    })
    return locked.acquired && locked.result ? locked.result : { channel, outcome: 'skipped_locked' }
  }

  return {
    /** One pass over every open or closing channel. */
    async runOnce(): Promise<CloseOutcome[]> {
      const outcomes: CloseOutcome[] = []
      for (const row of await registry.listActive()) {
        outcomes.push(await processChannel(row))
      }
      return outcomes
    },
    /** Closes one channel now, regardless of the automatic rules. */
    closeNow(row: ChannelRow, reason: CloseReason = 'operator'): Promise<CloseOutcome> {
      return processChannel(row, reason)
    },
    /** Warns when the closing account holds more XLM than it needs for fees. */
    async checkClosingAccount(): Promise<void> {
      try {
        const balance = await chain.readNativeBalance(config.recipient)
        if (balance === null) {
          logger.warn('mpp_session.closing_account_missing', { account: config.recipient })
        } else if (balance > config.maxClosingXlmStroops) {
          logger.warn('mpp_session.closing_account_overfunded', {
            account: config.recipient,
            balanceStroops: balance,
            maxStroops: config.maxClosingXlmStroops,
          })
        }
      } catch (error) {
        logger.warn('mpp_session.closing_account_check_failed', { error: errorMessage(error) })
      }
    },
  }
}

export type ChannelCloser = ReturnType<typeof createChannelCloser>
