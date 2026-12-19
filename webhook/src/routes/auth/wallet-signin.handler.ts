import { randomBytes, randomUUID } from 'node:crypto'
import { Response } from 'express'
import { logger } from '../../middleware/logger'
import { createWalletChallenge } from '../../repositories/wallet.repository'
import { syncUser } from '../../repositories/user.repository'
import {
  findWalletSignInUid,
  verifyWalletChallenge,
} from '../../services/wallet.service'
import {
  isStellarAccountAddress as isStellarAccount,
  verifyStellarEd25519,
} from '../../lib/stellar-wallet'
import {
  issueWalletSessionToken,
  stellarSignInUid,
  walletSessionConfigured,
} from '../../lib/wallet-session'
import {
  AuthError,
  ConflictError,
  ServiceUnavailableError,
  ValidationError,
} from '../../utils/errors'
import {
  challengeMessage,
  getWalletConfig,
  isSingleSignerAccount,
  TENANT_ID,
} from './wallet-challenge.handler'

const CHALLENGE_TTL_MS = 5 * 60 * 1000

/**
 * Synthetic email for wallet-only accounts. `users.email` is NOT NULL and
 * unique, so wallet-authenticated users get a deterministic address derived
 * from their uid; it is never used for delivery.
 */
function walletUserEmail(uid: string): string {
  return `${uid}@wallet.safetrust.invalid`
}

/**
 * Public challenge endpoint for wallet-only (agent) sign-in. Unlike
 * `/api/auth/wallet/challenge`, no Firebase session is required: the wallet
 * address itself determines the account uid (`stellar_<sha256(address)>`).
 */
export async function createWalletSignInChallengeHandler(
  req: { body: { wallet_address?: unknown } },
  res: Response
): Promise<Response> {
  const address = req.body.wallet_address
  if (typeof address === 'string' && address.startsWith('C')) {
    throw new ValidationError('UNSUPPORTED_STELLAR_ACCOUNT_TYPE', { code: 'unsupported_stellar_account_type' })
  }
  if (!isStellarAccount(address)) {
    throw new ValidationError('INVALID_STELLAR_ACCOUNT', { code: 'invalid_stellar_account' })
  }
  const config = getWalletConfig()
  if (!config) throw new ServiceUnavailableError('WALLET_CHALLENGE_NOT_CONFIGURED', { code: 'wallet_challenge_not_configured' })

  try {
    if (!await isSingleSignerAccount(address, config.network)) {
      throw new ValidationError('UNSUPPORTED_STELLAR_ACCOUNT_TYPE', { code: 'unsupported_stellar_account_type' })
    }
  } catch (err) {
    if (err instanceof ValidationError) throw err
    logger.error('auth.wallet_signin_challenge.account_lookup_failed')
    throw new ServiceUnavailableError('STELLAR_ACCOUNT_LOOKUP_FAILED', { code: 'stellar_account_lookup_failed' })
  }

  const uid = stellarSignInUid(address)
  const challengeId = randomUUID()
  const nonce = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS).toISOString()
  const message = challengeMessage({
    uid,
    walletAddress: address,
    tenant: TENANT_ID,
    domain: config.domain,
    network: config.network,
    nonce,
    expiresAt,
  })

  await createWalletChallenge({
    challengeId,
    uid,
    address,
    tenantId: TENANT_ID,
    domain: config.domain,
    network: config.network,
    nonce,
    expiresAt,
  })
  return res.status(200).json({ challengeId, challenge: message, expiresAt })
}

/**
 * Public verify endpoint for wallet-only sign-in. On a valid signature it
 * registers the wallet (when not already registered), provisions the
 * `stellar_<hash>` user row required by `user_wallets`, and returns a
 * wallet-session bearer token.
 */
export async function verifyWalletSignInHandler(
  req: { body: { challengeId?: unknown; signature?: unknown; is_primary?: unknown } },
  res: Response
): Promise<Response> {
  const { challengeId, signature, is_primary = false } = req.body
  if (typeof challengeId !== 'string' || !challengeId || typeof signature !== 'string' || !/^[a-fA-F0-9]{128}$/.test(signature)) {
    throw new ValidationError('INVALID_WALLET_CHALLENGE_REQUEST', { code: 'invalid_wallet_challenge_request' })
  }
  if (typeof is_primary !== 'boolean') throw new ValidationError('INVALID_IS_PRIMARY', { code: 'invalid_is_primary' })
  const config = getWalletConfig()
  if (!config) throw new ServiceUnavailableError('WALLET_CHALLENGE_NOT_CONFIGURED', { code: 'wallet_challenge_not_configured' })
  if (!walletSessionConfigured()) {
    throw new ServiceUnavailableError('WALLET_SESSION_NOT_CONFIGURED', { code: 'wallet_session_not_configured' })
  }

  // Read the challenge first so the derived uid is known before the wallet
  // row is inserted: `user_wallets.user_id` references `users.id`, so the
  // wallet-only user must exist inside the verification transaction.
  const challengeUid = await findWalletSignInUid(challengeId, TENANT_ID)
  if (challengeUid) {
    await syncUser(challengeUid, walletUserEmail(challengeUid))
  }

  try {
    const result = await verifyWalletChallenge({
      uid: challengeUid,
      challengeId,
      signature,
      isPrimary: is_primary,
      context: { tenant: TENANT_ID, domain: config.domain, network: config.network },
      verifySignature: verifyStellarEd25519,
      makeMessage: challengeMessage,
    })
    switch (result.kind) {
      case 'unknown':
        throw new ConflictError('WALLET_CHALLENGE_ALREADY_USED_OR_UNKNOWN', { code: 'wallet_challenge_already_used_or_unknown' })
      case 'user-mismatch':
        // The challenge was issued to a Firebase-authenticated account, not to
        // this wallet's sign-in uid: it cannot mint a wallet-only session.
        throw new AuthError('WALLET_CHALLENGE_USER_MISMATCH', { code: 'wallet_challenge_user_mismatch' })
      case 'expired':
        throw new AuthError('WALLET_CHALLENGE_EXPIRED', { code: 'wallet_challenge_expired' })
      case 'context-mismatch':
        throw new AuthError('WALLET_CHALLENGE_CONTEXT_MISMATCH', { code: 'wallet_challenge_context_mismatch' })
      case 'invalid-signature':
        throw new AuthError('INVALID_WALLET_SIGNATURE', { code: 'invalid_wallet_signature' })
      case 'already-registered':
        throw new ConflictError('WALLET_ALREADY_REGISTERED', { code: 'wallet_already_registered' })
      case 'verified': {
        const uid = stellarSignInUid(result.address)
        const token = issueWalletSessionToken({
          uid,
          walletAddress: result.address,
          tenantId: TENANT_ID,
        })
        if (!token) {
          throw new ServiceUnavailableError('WALLET_SESSION_NOT_CONFIGURED', { code: 'wallet_session_not_configured' })
        }
        return res.status(200).json({
          success: true,
          token,
          wallet_address: result.address,
          uid,
        })
      }
    }
  } catch (error: unknown) {
    const code = (error as { code?: string }).code
    if (code === '23505') throw new ConflictError('WALLET_ALREADY_REGISTERED', { code: 'wallet_already_registered' })
    throw error
  }
}
