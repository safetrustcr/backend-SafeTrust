import { randomBytes, randomUUID } from 'node:crypto'
import { Response } from 'express'
import { AuthenticatedRequest } from '../../middleware/auth.middleware'
import { createWalletChallenge } from '../../repositories/wallet.repository'
import { verifyWalletChallenge } from '../../services/wallet.service'
import { verifyStellarEd25519 } from '../../lib/stellar-wallet'
import {
  requireChallengeableWallet,
  requireWalletChallengeConfig,
  WALLET_CHALLENGE_TENANT_ID,
  WALLET_CHALLENGE_TTL_MS,
} from '../../lib/wallet-challenge'
import {
  AuthError,
  ConflictError,
  ValidationError,
} from '../../utils/errors'

function challengeMessage(input: {
  uid: string
  walletAddress: string
  tenant: string
  domain: string
  network: string
  nonce: string
  expiresAt: string
}): string {
  return JSON.stringify({
    purpose: 'SafeTrust wallet ownership verification',
    uid: input.uid,
    walletAddress: input.walletAddress,
    tenant: input.tenant,
    domain: input.domain,
    network: input.network,
    nonce: input.nonce,
    expiresAt: input.expiresAt,
  })
}

export async function createWalletChallengeHandler(
  req: AuthenticatedRequest & { body: { wallet_address?: unknown } },
  res: Response
): Promise<Response> {
  const { uid } = req.user!
  const { address, ...config } = await requireChallengeableWallet(req.body.wallet_address)

  const challengeId = randomUUID()
  const nonce = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + WALLET_CHALLENGE_TTL_MS).toISOString()
  const message = challengeMessage({
    uid,
    walletAddress: address,
    tenant: WALLET_CHALLENGE_TENANT_ID,
    domain: config.domain,
    network: config.network,
    nonce,
    expiresAt,
  })

  // Expired rows are removed whenever a challenge is issued; the expires_at
  // index keeps this opportunistic TTL cleanup bounded as the table grows.
  await createWalletChallenge({
    challengeId,
    uid,
    address,
    tenantId: WALLET_CHALLENGE_TENANT_ID,
    domain: config.domain,
    network: config.network,
    nonce,
    expiresAt,
  })
  return res.status(200).json({ challengeId, challenge: message, expiresAt })
}

export async function verifyWalletChallengeHandler(
  req: AuthenticatedRequest & { body: { challengeId?: unknown; signature?: unknown; is_primary?: unknown } },
  res: Response
): Promise<Response> {
  const { uid } = req.user!
  const { challengeId, signature, is_primary = false } = req.body
  if (typeof challengeId !== 'string' || !challengeId || typeof signature !== 'string' || !/^[a-fA-F0-9]{128}$/.test(signature)) {
    throw new ValidationError('INVALID_WALLET_CHALLENGE_REQUEST', { code: 'invalid_wallet_challenge_request' })
  }
  if (typeof is_primary !== 'boolean') throw new ValidationError('INVALID_IS_PRIMARY', { code: 'invalid_is_primary' })
  const config = requireWalletChallengeConfig()

  try {
    const result = await verifyWalletChallenge({
      uid,
      challengeId,
      signature,
      isPrimary: is_primary,
      context: { tenant: WALLET_CHALLENGE_TENANT_ID, domain: config.domain, network: config.network },
      verifySignature: verifyStellarEd25519,
      makeMessage: challengeMessage,
    })
    switch (result.kind) {
      case 'unknown':
        throw new ConflictError('WALLET_CHALLENGE_ALREADY_USED_OR_UNKNOWN', { code: 'wallet_challenge_already_used_or_unknown' })
      case 'user-mismatch':
        throw new AuthError('WALLET_CHALLENGE_USER_MISMATCH', { code: 'wallet_challenge_user_mismatch' })
      case 'expired':
        throw new AuthError('WALLET_CHALLENGE_EXPIRED', { code: 'wallet_challenge_expired' })
      case 'context-mismatch':
        throw new AuthError('WALLET_CHALLENGE_CONTEXT_MISMATCH', { code: 'wallet_challenge_context_mismatch' })
      case 'invalid-signature':
        throw new AuthError('INVALID_WALLET_SIGNATURE', { code: 'invalid_wallet_signature' })
      case 'already-registered':
        throw new ConflictError('WALLET_ALREADY_REGISTERED', { code: 'wallet_already_registered' })
      case 'verified':
        return res.status(200).json({ success: true, wallet_address: result.address })
    }
  } catch (error: unknown) {
    const code = (error as { code?: string }).code
    if (code === '23505') throw new ConflictError('WALLET_ALREADY_REGISTERED', { code: 'wallet_already_registered' })
    throw error
  }
}
