import { randomBytes, randomUUID } from 'node:crypto'
import { Request, Response } from 'express'
import { getApp } from 'firebase-admin/app'
import {
  requireChallengeableWallet,
  requireWalletChallengeConfig,
  WALLET_CHALLENGE_TENANT_ID,
  WALLET_CHALLENGE_TTL_MS,
} from '../../lib/wallet-challenge'
import { logger } from '../../middleware/logger'
import { createWalletSessionChallenge } from '../../repositories/wallet-session.repository'
import {
  redeemWalletSessionChallenge,
  walletSessionMessage,
  type RedeemWalletSessionResult,
} from '../../services/wallet-session.service'
import {
  AuthError,
  ConflictError,
  ForbiddenError,
  ServiceUnavailableError,
} from '../../utils/errors'

/**
 * The Firebase web API key identifies the project to the client; it is not a
 * secret. Returning it means an agent needs nothing but its wallet.
 */
function requireFirebaseSignIn(): string {
  const apiKey = process.env.FIREBASE_WEB_API_KEY?.trim()
  let initialized = true
  try {
    getApp()
  } catch {
    initialized = false
  }
  if (!apiKey || !initialized) {
    throw new ServiceUnavailableError('WALLET_SESSION_NOT_CONFIGURED', { code: 'wallet_session_not_configured' })
  }
  return apiKey
}

export async function createWalletSessionChallengeHandler(req: Request, res: Response): Promise<Response> {
  requireFirebaseSignIn()
  const { address, domain, network } = await requireChallengeableWallet(req.body.wallet_address)

  const challengeId = randomUUID()
  const nonce = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + WALLET_CHALLENGE_TTL_MS).toISOString()
  await createWalletSessionChallenge({
    challengeId,
    address,
    tenantId: WALLET_CHALLENGE_TENANT_ID,
    domain,
    network,
    nonce,
    expiresAt,
  })
  const challenge = walletSessionMessage({
    walletAddress: address,
    tenant: WALLET_CHALLENGE_TENANT_ID,
    domain,
    network,
    nonce,
    expiresAt,
  })
  return res.status(200).json({ challengeId, challenge, expiresAt })
}

export async function verifyWalletSessionHandler(req: Request, res: Response): Promise<Response> {
  const apiKey = requireFirebaseSignIn()
  const { domain, network } = requireWalletChallengeConfig()

  let result: RedeemWalletSessionResult
  try {
    result = await redeemWalletSessionChallenge({
      challengeId: req.body.challengeId,
      signature: req.body.signature,
      context: { tenant: WALLET_CHALLENGE_TENANT_ID, domain, network },
    })
  } catch (error: unknown) {
    // The wallet was linked to another account while this sign-in was running.
    if ((error as { code?: string }).code === '23505') {
      throw new ConflictError('WALLET_BELONGS_TO_ACCOUNT', { code: 'wallet_belongs_to_account' })
    }
    throw error
  }

  switch (result.kind) {
    case 'unknown':
      throw new ConflictError('WALLET_CHALLENGE_ALREADY_USED_OR_UNKNOWN', { code: 'wallet_challenge_already_used_or_unknown' })
    case 'expired':
      throw new AuthError('WALLET_CHALLENGE_EXPIRED', { code: 'wallet_challenge_expired' })
    case 'context-mismatch':
      throw new AuthError('WALLET_CHALLENGE_CONTEXT_MISMATCH', { code: 'wallet_challenge_context_mismatch' })
    case 'invalid-signature':
      throw new AuthError('INVALID_WALLET_SIGNATURE', { code: 'invalid_wallet_signature' })
    case 'wallet-in-use':
      throw new ConflictError('WALLET_BELONGS_TO_ACCOUNT', { code: 'wallet_belongs_to_account' })
    case 'role-not-allowed':
      throw new ForbiddenError('WALLET_SESSION_ROLE_NOT_ALLOWED', { code: 'wallet_session_role_not_allowed' })
    case 'signed-in': {
      // Loaded on first use, as in services/claims.ts.
      const { getAuth } = await import('firebase-admin/auth')
      const customToken = await getAuth().createCustomToken(result.uid, {
        // Firebase copies these into every ID token of this session, including
        // renewed ones; auth.middleware reads them (issue #942).
        actor: 'agent',
        wallet: result.address,
      })
      logger.info('auth.wallet_session.signed_in', { uid: result.uid })
      return res.status(200).set('Cache-Control', 'no-store').json({
        customToken,
        firebaseApiKey: apiKey,
        uid: result.uid,
        wallet_address: result.address,
      })
    }
  }
}
