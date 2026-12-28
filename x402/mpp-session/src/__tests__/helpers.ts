import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { loadSessionConfig, type SessionConfig } from '../config'
import type { ChainClient, ChannelOnChain, CloseTxStatus, PreparedClose } from '../chain'
import type { Logger } from '../logger'
import type { ChannelRegistry, ChannelRow, CloseReason } from '../registry'
import type { AtomicStore, Change } from '../store/types'

export const WASM_HASH = 'a'.repeat(64)
export const closingKeypair = Keypair.random()
export const funderKeypair = Keypair.random()
export const commitmentKeypair = Keypair.random()

export function contractAddress(seed = Math.random()): string {
  const bytes = Buffer.alloc(32)
  bytes.writeDoubleLE(seed, 0)
  bytes.write(String(seed), 8)
  return StrKey.encodeContract(bytes)
}

export const CHANNEL = contractAddress(1)

export function testConfig(overrides: Record<string, string> = {}): SessionConfig {
  return loadSessionConfig({
    MPP_SESSION_ENABLED: 'true',
    STELLAR_NETWORK: 'testnet',
    MPP_SESSION_CLOSE_SECRET: closingKeypair.secret(),
    MPP_SECRET_KEY: 'test-challenge-secret-that-is-long-enough',
    MPP_SESSION_CHANNEL_WASM_HASHES: WASM_HASH,
    MPP_SESSION_MIN_REFUND_WAITING_PERIOD: '100',
    MPP_SESSION_MIN_DEPOSIT: '0.05',
    MPP_SESSION_PRICE: '0.005',
    MPP_SESSION_IDLE_CLOSE_MINUTES: '60',
    ...overrides,
  })
}

export function onChain(config: SessionConfig, overrides: Partial<ChannelOnChain> = {}): ChannelOnChain {
  return {
    channel: CHANNEL,
    wasmHash: WASM_HASH,
    token: config.currency,
    from: funderKeypair.publicKey(),
    to: config.recipient,
    commitmentKey: commitmentKeypair.publicKey(),
    refundWaitingPeriod: 200,
    balance: 1_000_000n,
    withdrawn: 0n,
    closeEffectiveAtLedger: null,
    currentLedger: 1000,
    ...overrides,
  }
}

export interface LogLine {
  level: string
  message: string
  fields?: Record<string, unknown>
}

export function memoryLogger(): Logger & { lines: LogLine[] } {
  const lines: LogLine[] = []
  const push = (level: string) => (message: string, fields?: Record<string, unknown>) => {
    lines.push({ level, message, ...(fields ? { fields } : {}) })
  }
  return { lines, debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') }
}

/** Single-process AtomicStore with the same contract as the PostgreSQL one. */
export function memoryStore(): AtomicStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)))
  return {
    data,
    async get(key) {
      return data.has(key) ? clone(data.get(key)) : null
    },
    async put(key, value) {
      data.set(key, clone(value))
    },
    async delete(key) {
      data.delete(key)
    },
    async update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>) {
      const change = fn(data.has(key) ? clone(data.get(key)) : null)
      if (change.op === 'set') data.set(key, clone(change.value))
      if (change.op === 'delete') data.delete(key)
      return change.result
    },
  }
}

export function channelRow(config: SessionConfig, overrides: Partial<ChannelRow> = {}): ChannelRow {
  return {
    channel_address: CHANNEL,
    network: config.network,
    funder_address: funderKeypair.publicKey(),
    commitment_key: commitmentKeypair.publicKey(),
    recipient_address: config.recipient,
    token_address: config.currency,
    wasm_hash: WASM_HASH,
    refund_waiting_period: 200,
    initial_balance: '1000000',
    status: 'open',
    close_reason: null,
    close_amount: null,
    close_tx_hash: null,
    close_tx_envelope: null,
    close_tx_expires_at: null,
    close_attempts: 0,
    close_last_error: null,
    closed_at: null,
    registered_at: new Date('2026-12-18T10:00:00Z'),
    ...overrides,
  }
}

/** In-memory registry with the same semantics as the SQL one. */
export function memoryRegistry(rows: ChannelRow[] = []): ChannelRegistry & {
  rows: Map<string, ChannelRow>
  payments: Array<{ channel: string; challengeId: string; amount: bigint; cumulativeAmount: bigint }>
} {
  const map = new Map(rows.map((row) => [row.channel_address, { ...row }]))
  const payments: Array<{ channel: string; challengeId: string; amount: bigint; cumulativeAmount: bigint }> = []
  const locks = new Set<string>()
  const must = (channel: string): ChannelRow => {
    const row = map.get(channel)
    if (!row) throw new Error(`no channel ${channel}`)
    return row
  }
  return {
    rows: map,
    payments,
    async register() {
      throw new Error('not used in these tests')
    },
    async get(channel) {
      const row = map.get(channel)
      return row ? { ...row } : null
    },
    async listActive() {
      return [...map.values()].filter((row) => row.status !== 'closed').map((row) => ({ ...row }))
    },
    async listByFunder(funder) {
      return [...map.values()].filter((row) => row.funder_address === funder)
    },
    async recordPayment({ channel, challengeId, amount, cumulativeAmount }) {
      if (payments.some((payment) => payment.challengeId === challengeId)) return
      payments.push({ channel, challengeId, amount, cumulativeAmount })
    },
    async paymentTotals(channel) {
      const mine = payments.filter((payment) => payment.channel === channel)
      return { count: mine.length, total: mine.reduce((sum, payment) => sum + payment.amount, 0n) }
    },
    async markClosing(channel, reason: CloseReason) {
      const row = must(channel)
      if (row.status === 'closed') return false
      row.status = 'closing'
      row.close_reason = row.close_reason ?? reason
      return true
    },
    async recordCloseAttempt(channel, attempt) {
      const row = must(channel)
      row.close_amount = attempt.amount.toString()
      row.close_tx_hash = attempt.hash
      row.close_tx_envelope = attempt.envelopeXdr
      row.close_tx_expires_at = attempt.expiresAt
      row.close_attempts += 1
      row.close_last_error = null
    },
    async recordCloseError(channel, message) {
      must(channel).close_last_error = message
    },
    async markClosed(channel, { amount, hash }) {
      const row = must(channel)
      row.status = 'closed'
      row.close_amount = amount.toString()
      row.close_tx_hash = hash ?? row.close_tx_hash
      row.close_tx_envelope = null
      row.closed_at = new Date()
    },
    async withCloseLock(channel, fn) {
      if (locks.has(channel)) return { acquired: false }
      locks.add(channel)
      try {
        return { acquired: true, result: await fn() }
      } finally {
        locks.delete(channel)
      }
    },
  }
}

/** Scriptable chain: an in-memory channel contract plus a fake transaction pool. */
export function fakeChain(state: ChannelOnChain) {
  const sent: string[] = []
  const statuses = new Map<string, CloseTxStatus>()
  let prepared = 0
  const client: ChainClient & {
    state: ChannelOnChain
    sent: string[]
    statuses: Map<string, CloseTxStatus>
    /** When set, the next sendClose throws after "broadcasting". */
    failNextSend: boolean
    /** Status a freshly sent transaction reports. */
    landAs: CloseTxStatus
  } = {
    state,
    sent,
    statuses,
    failNextSend: false,
    landAs: 'SUCCESS',
    async readChannel() {
      return { ...client.state }
    },
    async readNativeBalance() {
      return 50_000_000n
    },
    async prepareClose({ amount }): Promise<PreparedClose> {
      prepared += 1
      const hash = prepared.toString(16).padStart(64, '0')
      return {
        hash,
        envelopeXdr: `envelope-${hash}-${amount}`,
        expiresAt: new Date(Date.now() + 120_000),
        feeStroops: 100_000n,
      }
    },
    async sendClose(envelopeXdr) {
      sent.push(envelopeXdr)
      const hash = envelopeXdr.split('-')[1] ?? ''
      const amount = BigInt(envelopeXdr.split('-')[2] ?? '0')
      if (client.landAs === 'SUCCESS' && !statuses.has(hash)) {
        // The contract pays out amount - withdrawn and refunds the rest.
        client.state = {
          ...client.state,
          withdrawn: amount,
          balance: 0n,
          closeEffectiveAtLedger: client.state.currentLedger,
        }
      }
      statuses.set(hash, client.landAs)
      if (client.failNextSend) {
        client.failNextSend = false
        throw new Error('connection reset after broadcast')
      }
    },
    async getCloseStatus(hash) {
      return statuses.get(hash) ?? 'NOT_FOUND'
    },
  }
  return client
}
