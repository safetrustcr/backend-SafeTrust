import type { Pool, PoolClient } from 'pg'
import { StrKey } from '@stellar/stellar-sdk'
import type { ChainClient, ChannelOnChain } from './chain'
import type { SessionConfig } from './config'
import { paymentOutboxPrefix } from './store/types'

export type ChannelStatus = 'open' | 'closing' | 'closed'
export type CloseReason = 'idle' | 'near_empty' | 'refund_started' | 'operator'

export interface ChannelRow {
  channel_address: string
  network: string
  funder_address: string
  commitment_key: string
  recipient_address: string
  token_address: string
  wasm_hash: string
  refund_waiting_period: number
  initial_balance: string
  status: ChannelStatus
  close_reason: CloseReason | null
  close_amount: string | null
  close_tx_hash: string | null
  close_tx_envelope: string | null
  close_tx_expires_at: Date | null
  close_attempts: number
  close_last_error: string | null
  closed_at: Date | null
  registered_at: Date
}

/** Why a channel was refused. Codes are stable so agents can act on them. */
export class ChannelRejectedError extends Error {
  constructor(
    readonly code:
      | 'invalid_channel'
      | 'not_found'
      | 'wasm_not_allowed'
      | 'wrong_recipient'
      | 'wrong_asset'
      | 'refund_period_too_short'
      | 'closing'
      | 'already_withdrawn'
      | 'insufficient_balance'
      | 'already_closed'
      | 'chain_unavailable',
    message: string
  ) {
    super(message)
    this.name = 'ChannelRejectedError'
  }
}

/**
 * Checks a channel as read from the network against SafeTrust's requirements.
 * Nothing here comes from the request: the caller only names the contract.
 */
export function assertChannelAcceptable(chain: ChannelOnChain, config: SessionConfig): void {
  if (!config.allowedWasmHashes.includes(chain.wasmHash)) {
    throw new ChannelRejectedError('wasm_not_allowed', 'Channel contract code is not a reviewed one-way-channel build')
  }
  if (chain.to !== config.recipient) {
    throw new ChannelRejectedError('wrong_recipient', 'Channel does not pay SafeTrust')
  }
  if (chain.token !== config.currency) {
    throw new ChannelRejectedError('wrong_asset', 'Channel does not hold the accepted asset')
  }
  if (!StrKey.isValidEd25519PublicKey(chain.commitmentKey)) {
    throw new ChannelRejectedError('invalid_channel', 'Channel commitment key is not a valid ed25519 key')
  }
  if (chain.refundWaitingPeriod < config.minRefundWaitingPeriod) {
    throw new ChannelRejectedError(
      'refund_period_too_short',
      `Refund waiting period must be at least ${config.minRefundWaitingPeriod} ledgers`
    )
  }
  if (chain.closeEffectiveAtLedger !== null) {
    throw new ChannelRejectedError('closing', 'Channel is already closing or closed')
  }
  if (chain.withdrawn !== 0n) {
    throw new ChannelRejectedError('already_withdrawn', 'Channel has prior withdrawals; open a new channel')
  }
  if (chain.balance < config.minDeposit) {
    throw new ChannelRejectedError('insufficient_balance', 'Channel balance is below the minimum deposit')
  }
}

const COLUMNS = `channel_address, network, funder_address, commitment_key, recipient_address,
  token_address, wasm_hash, refund_waiting_period, initial_balance::text AS initial_balance, status,
  close_reason, close_amount::text AS close_amount, close_tx_hash, close_tx_envelope, close_tx_expires_at,
  close_attempts, close_last_error, closed_at, registered_at`

export interface ChannelRegistry {
  register(channel: string): Promise<{ row: ChannelRow; created: boolean }>
  get(channel: string): Promise<ChannelRow | null>
  listActive(): Promise<ChannelRow[]>
  listByFunder(funder: string): Promise<ChannelRow[]>
  recordPayment(input: {
    channel: string
    challengeId: string
    amount: bigint
    cumulativeAmount: bigint
    resource: string
  }): Promise<void>
  paymentTotals(channel: string): Promise<{ count: number; total: bigint }>
  /** Marks the channel closing. Returns false if it is already closed. */
  markClosing(channel: string, reason: CloseReason): Promise<boolean>
  recordCloseAttempt(
    channel: string,
    attempt: { amount: bigint; hash: string; envelopeXdr: string; expiresAt: Date }
  ): Promise<void>
  recordCloseError(channel: string, message: string): Promise<void>
  markClosed(channel: string, input: { amount: bigint; hash: string | null }): Promise<void>
  /** Runs `fn` while holding a session advisory lock for the channel; skips if another worker holds it. */
  withCloseLock<T>(channel: string, fn: () => Promise<T>): Promise<{ acquired: boolean; result?: T }>
}

export function createChannelRegistry(deps: {
  pool: Pool
  chain: ChainClient
  config: SessionConfig
}): ChannelRegistry {
  const { pool, chain, config } = deps
  const one = async (db: Pool | PoolClient, sql: string, params: unknown[]): Promise<ChannelRow | null> => {
    const { rows } = await db.query<ChannelRow>(sql, params)
    return rows[0] ?? null
  }

  const get = (channel: string) =>
    one(pool, `SELECT ${COLUMNS} FROM safetrust.mpp_session_channels WHERE channel_address = $1`, [channel])

  return {
    get,

    async register(channel) {
      if (!StrKey.isValidContract(channel)) {
        throw new ChannelRejectedError('invalid_channel', 'channel must be a contract address (C...)')
      }
      const existing = await get(channel)
      if (existing) {
        if (existing.status !== 'open') {
          throw new ChannelRejectedError('already_closed', 'Channel is closing or closed; open a new channel')
        }
        return { row: existing, created: false }
      }

      let onChain: ChannelOnChain
      try {
        onChain = await chain.readChannel(channel)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/not found|Not a contract|commitment key|not a WASM/i.test(message)) {
          throw new ChannelRejectedError('not_found', 'Channel contract was not found or is not a one-way channel')
        }
        throw new ChannelRejectedError('chain_unavailable', 'Could not read the channel from the network; retry later')
      }
      assertChannelAcceptable(onChain, config)

      const inserted = await one(
        pool,
        `INSERT INTO safetrust.mpp_session_channels
           (channel_address, network, funder_address, commitment_key, recipient_address,
            token_address, wasm_hash, refund_waiting_period, initial_balance)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (channel_address) DO NOTHING
         RETURNING ${COLUMNS}`,
        [
          channel,
          config.network,
          onChain.from,
          onChain.commitmentKey,
          onChain.to,
          onChain.token,
          onChain.wasmHash,
          onChain.refundWaitingPeriod,
          onChain.balance.toString(),
        ]
      )
      if (inserted) return { row: inserted, created: true }
      // Lost a race with a parallel registration of the same channel.
      const row = await get(channel)
      if (!row) throw new Error('Channel registration vanished')
      return { row, created: false }
    },

    async listActive() {
      const { rows } = await pool.query<ChannelRow>(
        `SELECT ${COLUMNS} FROM safetrust.mpp_session_channels
          WHERE status IN ('open', 'closing') ORDER BY registered_at`
      )
      return rows
    },

    async listByFunder(funder) {
      const { rows } = await pool.query<ChannelRow>(
        `SELECT ${COLUMNS} FROM safetrust.mpp_session_channels
          WHERE funder_address = $1 ORDER BY registered_at DESC LIMIT 50`,
        [funder]
      )
      return rows
    },

    async recordPayment({ channel, challengeId, amount, cumulativeAmount, resource }) {
      await pool.query(
        `INSERT INTO safetrust.mpp_session_payments
           (channel_address, challenge_id, amount, cumulative_amount, resource)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (challenge_id) DO NOTHING`,
        [channel, challengeId, amount.toString(), cumulativeAmount.toString(), resource.slice(0, 500)]
      )
    },

    async paymentTotals(channel) {
      // Move rows the gateway could not write into the table first, in one
      // statement, so a row is never lost or counted twice.
      await pool.query(
        `WITH replayed AS (
           DELETE FROM safetrust.mpp_session_store WHERE starts_with(key, $1) RETURNING value
         )
         INSERT INTO safetrust.mpp_session_payments
           (channel_address, challenge_id, amount, cumulative_amount, resource, paid_at)
         SELECT value->>'channel', value->>'challengeId', (value->>'amount')::numeric,
                (value->>'cumulativeAmount')::numeric, LEFT(value->>'resource', 500),
                (value->>'createdAt')::timestamptz
           FROM replayed
         ON CONFLICT (challenge_id) DO NOTHING`,
        [paymentOutboxPrefix(channel)]
      )
      const { rows } = await pool.query<{ count: string; total: string }>(
        `SELECT COUNT(*)::text AS count, COALESCE(SUM(amount), 0)::text AS total
           FROM safetrust.mpp_session_payments WHERE channel_address = $1`,
        [channel]
      )
      return { count: Number(rows[0]?.count ?? 0), total: BigInt(rows[0]?.total ?? '0') }
    },

    async markClosing(channel, reason) {
      const { rowCount } = await pool.query(
        `UPDATE safetrust.mpp_session_channels
            SET status = 'closing', close_reason = COALESCE(close_reason, $2), updated_at = NOW()
          WHERE channel_address = $1 AND status IN ('open', 'closing')`,
        [channel, reason]
      )
      return (rowCount ?? 0) > 0
    },

    async recordCloseAttempt(channel, attempt) {
      await pool.query(
        `UPDATE safetrust.mpp_session_channels
            SET close_amount = $2, close_tx_hash = $3, close_tx_envelope = $4, close_tx_expires_at = $5,
                close_attempts = close_attempts + 1, close_last_error = NULL, updated_at = NOW()
          WHERE channel_address = $1`,
        [channel, attempt.amount.toString(), attempt.hash, attempt.envelopeXdr, attempt.expiresAt]
      )
    },

    async recordCloseError(channel, message) {
      await pool.query(
        `UPDATE safetrust.mpp_session_channels
            SET close_last_error = $2, updated_at = NOW()
          WHERE channel_address = $1`,
        [channel, message.slice(0, 1000)]
      )
    },

    async markClosed(channel, { amount, hash }) {
      await pool.query(
        `UPDATE safetrust.mpp_session_channels
            SET status = 'closed', close_amount = $2, close_tx_hash = COALESCE($3, close_tx_hash),
                close_tx_envelope = NULL, close_last_error = NULL, closed_at = NOW(), updated_at = NOW()
          WHERE channel_address = $1`,
        [channel, amount.toString(), hash]
      )
    },

    async withCloseLock(channel, fn) {
      const max = (pool as { options?: { max?: number } }).options?.max ?? 10
      if (!Number.isInteger(max) || max < 2) {
        throw new Error('[mpp-session] MPP_SESSION_DB_POOL_MAX must be at least 2 to run close locks')
      }
      const client = await pool.connect()
      try {
        const { rows } = await client.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked`,
          [`mpp-session-close:${channel}`]
        )
        if (!rows[0]?.locked) return { acquired: false }
        try {
          return { acquired: true, result: await fn() }
        } finally {
          await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [`mpp-session-close:${channel}`])
        }
      } finally {
        client.release()
      }
    },
  }
}
