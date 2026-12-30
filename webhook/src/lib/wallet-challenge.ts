import { logger } from '../middleware/logger'
import { ServiceUnavailableError, ValidationError } from '../utils/errors'
import { isStellarAccountAddress } from './stellar-wallet'

/** Rules shared by the wallet-linking and wallet sign-in challenges. */
export const WALLET_CHALLENGE_TENANT_ID = 'safetrust'
export const WALLET_CHALLENGE_TTL_MS = 5 * 60 * 1000

export interface WalletChallengeConfig {
  domain: string
  network: string
}

export function requireWalletChallengeConfig(): WalletChallengeConfig {
  const domain = process.env.WALLET_CHALLENGE_DOMAIN?.trim().toLowerCase()
  if (!domain) {
    throw new ServiceUnavailableError('WALLET_CHALLENGE_NOT_CONFIGURED', { code: 'wallet_challenge_not_configured' })
  }
  return { domain, network: process.env.STELLAR_NETWORK ?? 'testnet' }
}

async function isSingleSignerAccount(address: string, network: string): Promise<boolean> {
  if (network !== 'mainnet' && network !== 'testnet') {
    throw new Error('Unsupported Stellar network')
  }
  const horizon = network === 'mainnet'
    ? 'https://horizon.stellar.org'
    : 'https://horizon-testnet.stellar.org'
  const accountPath = `/accounts/${encodeURIComponent(address)}`
  const response = await fetch(new URL(accountPath, horizon).toString())
  if (response.status === 404) return false
  if (!response.ok) throw new Error('Stellar account lookup failed')
  const account = await response.json() as {
    thresholds?: { low_threshold?: number; med_threshold?: number; high_threshold?: number }
    signers?: Array<{ key?: string; weight?: number }>
  }
  const signer = account.signers?.length === 1 ? account.signers[0] : undefined
  const weight = signer?.weight ?? 0
  const t = account.thresholds ?? {}
  return signer?.key === address
    && weight > 0
    && (t.low_threshold ?? 0) <= weight
    && (t.med_threshold ?? 0) <= weight
    && (t.high_threshold ?? 0) <= weight
}

/**
 * Accepts only a funded `G…` account that its own key fully controls, and
 * returns the challenge configuration. One signature proves nothing about a
 * multi-signer or contract account.
 */
export async function requireChallengeableWallet(
  address: unknown
): Promise<WalletChallengeConfig & { address: string }> {
  if (typeof address === 'string' && address.startsWith('C')) {
    throw new ValidationError('UNSUPPORTED_STELLAR_ACCOUNT_TYPE', { code: 'unsupported_stellar_account_type' })
  }
  if (!isStellarAccountAddress(address)) {
    throw new ValidationError('INVALID_STELLAR_ACCOUNT', { code: 'invalid_stellar_account' })
  }
  const config = requireWalletChallengeConfig()

  let singleSigner: boolean
  try {
    singleSigner = await isSingleSignerAccount(address, config.network)
  } catch {
    logger.error('auth.wallet_challenge.account_lookup_failed')
    throw new ServiceUnavailableError('STELLAR_ACCOUNT_LOOKUP_FAILED', { code: 'stellar_account_lookup_failed' })
  }
  if (!singleSigner) {
    throw new ValidationError('UNSUPPORTED_STELLAR_ACCOUNT_TYPE', { code: 'unsupported_stellar_account_type' })
  }
  return { ...config, address }
}
