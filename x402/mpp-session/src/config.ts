import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk'
import { toBaseUnits } from './amounts'

/** USDC Stellar Asset Contract on testnet. */
export const USDC_SAC_TESTNET = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
export const DEFAULT_TESTNET_RPC_URL = 'https://soroban-testnet.stellar.org'
export const SESSION_NETWORK = 'stellar:testnet' as const

export interface SessionConfig {
  /** MPP_SESSION_ENABLED. Off by default; the service refuses to serve when off. */
  enabled: boolean
  /** Always `stellar:testnet`: the channel contract is experimental and unaudited. */
  network: typeof SESSION_NETWORK
  networkPassphrase: string
  rpcUrl: string
  /** Public key of the closing account. It is also the channel recipient (`to`). */
  recipient: string
  /** Closing key. Never logged; see logger.ts. */
  closingSecret: string
  /** Token contract every registered channel must pay out in. */
  currency: string
  /** WASM hashes (hex) of the reviewed one-way-channel contract builds. */
  allowedWasmHashes: string[]
  /** Minimum refund waiting period, in ledgers, a channel must give us to react. */
  minRefundWaitingPeriod: number
  /** Minimum on-chain balance (base units) a channel must hold at registration. */
  minDeposit: bigint
  /** Price of one paid request, human-readable USDC ("0.005"). */
  price: string
  /** HMAC key binding MPP challenges to their contents. */
  challengeSecret: string
  /** Close a channel when no voucher has been accepted for this long. */
  idleCloseMs: number
  /** Close a channel when its unspent balance drops below this (base units). */
  nearEmptyThreshold: bigint
  /** Warn when the closing account holds more XLM than this (stroops). */
  maxClosingXlmStroops: bigint
  /** How often the close job runs. */
  closeJobIntervalMs: number
  port: number
  realm: string
}

type Env = Record<string, string | undefined>

function flag(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase())
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`[mpp-session] ${name} must be a positive integer, got '${value}'`)
  }
  return parsed
}

/**
 * Reads and validates the session configuration.
 *
 * Disabled (the default) needs nothing else. Enabled refuses to start unless
 * the network is testnet and every security-relevant value is present, so a
 * half-configured deployment can never accept vouchers it cannot close.
 */
export function loadSessionConfig(env: Env = process.env): SessionConfig {
  const enabled = flag(env.MPP_SESSION_ENABLED)
  const rawNetwork = (env.STELLAR_NETWORK ?? 'testnet').trim().toLowerCase()
  const isTestnet = rawNetwork === 'testnet' || rawNetwork === SESSION_NETWORK

  const price = (env.MPP_SESSION_PRICE ?? '0.005').trim()
  const priceUnits = toBaseUnits(price)
  if (priceUnits <= 0n) throw new Error('[mpp-session] MPP_SESSION_PRICE must be greater than zero')

  const base = {
    enabled,
    network: SESSION_NETWORK,
    networkPassphrase: Networks.TESTNET,
    rpcUrl: (env.MPP_SESSION_RPC_URL ?? '').trim() || DEFAULT_TESTNET_RPC_URL,
    currency: (env.MPP_SESSION_CURRENCY ?? '').trim() || USDC_SAC_TESTNET,
    minRefundWaitingPeriod: positiveInt(
      'MPP_SESSION_MIN_REFUND_WAITING_PERIOD',
      env.MPP_SESSION_MIN_REFUND_WAITING_PERIOD,
      // About 24 hours at ~5 seconds per ledger.
      17_280
    ),
    minDeposit: toBaseUnits((env.MPP_SESSION_MIN_DEPOSIT ?? '0.05').trim()),
    price,
    idleCloseMs: positiveInt('MPP_SESSION_IDLE_CLOSE_MINUTES', env.MPP_SESSION_IDLE_CLOSE_MINUTES, 60) * 60_000,
    nearEmptyThreshold:
      env.MPP_SESSION_NEAR_EMPTY !== undefined && env.MPP_SESSION_NEAR_EMPTY.trim() !== ''
        ? toBaseUnits(env.MPP_SESSION_NEAR_EMPTY.trim())
        : priceUnits * 2n,
    maxClosingXlmStroops: toBaseUnits((env.MPP_SESSION_CLOSING_MAX_XLM ?? '25').trim()),
    closeJobIntervalMs: (() => {
      const seconds = positiveInt('MPP_SESSION_CLOSE_JOB_INTERVAL_SECONDS', env.MPP_SESSION_CLOSE_JOB_INTERVAL_SECONDS, 60)
      const ms = seconds * 1000
      if (ms > 2147483647) {
        throw new Error('[mpp-session] MPP_SESSION_CLOSE_JOB_INTERVAL_SECONDS is too large')
      }
      return ms
    })(),
    port: positiveInt('MPP_SESSION_PORT', env.MPP_SESSION_PORT, 3402),
    realm: (env.MPP_SESSION_REALM ?? '').trim() || 'SafeTrust',
    allowedWasmHashes: (env.MPP_SESSION_CHANNEL_WASM_HASHES ?? '')
      .split(',')
      .map((hash) => hash.trim().toLowerCase())
      .filter(Boolean),
  }

  if (!enabled) {
    return { ...base, recipient: '', closingSecret: '', challengeSecret: '' }
  }

  if (!isTestnet) {
    throw new Error(
      '[mpp-session] MPP Session runs on Stellar testnet only. The one-way-channel contract is experimental and not audited; set STELLAR_NETWORK=testnet or MPP_SESSION_ENABLED=false.'
    )
  }

  const closingSecret = (env.MPP_SESSION_CLOSE_SECRET ?? '').trim()
  if (!StrKey.isValidEd25519SecretSeed(closingSecret)) {
    // Never echo the value: it may be a real key with a typo.
    throw new Error('[mpp-session] MPP_SESSION_CLOSE_SECRET must be a valid Stellar secret seed')
  }
  const recipient = Keypair.fromSecret(closingSecret).publicKey()

  const challengeSecret = (env.MPP_SECRET_KEY ?? '').trim()
  if (challengeSecret.length < 32) {
    throw new Error('[mpp-session] MPP_SECRET_KEY must be at least 32 characters')
  }

  if (!StrKey.isValidContract(base.currency)) {
    throw new Error('[mpp-session] MPP_SESSION_CURRENCY must be a token contract address (C...)')
  }

  if (base.allowedWasmHashes.length === 0) {
    throw new Error(
      '[mpp-session] MPP_SESSION_CHANNEL_WASM_HASHES must list the reviewed one-way-channel WASM hash(es)'
    )
  }
  for (const hash of base.allowedWasmHashes) {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error(`[mpp-session] Invalid WASM hash '${hash}' in MPP_SESSION_CHANNEL_WASM_HASHES`)
    }
  }

  if (base.nearEmptyThreshold < priceUnits) {
    throw new Error('[mpp-session] MPP_SESSION_NEAR_EMPTY must be at least MPP_SESSION_PRICE')
  }

  return { ...base, recipient, closingSecret, challengeSecret }
}
