import { randomBytes, randomUUID } from 'node:crypto'
import { Response } from 'express'
import { AuthenticatedRequest } from '../../middleware/auth.middleware'
import {
  consumeChallengeAndLinkWallet,
  createAgentWalletChallenge,
  findAgentWalletChallenge,
  listActiveAgentWallets,
  revokeAgentWallet,
  userOwnsWallet,
} from '../../repositories/agent-wallet.repository'
import { isStellarAccountAddress, verifyStellarEd25519 } from '../../lib/stellar-wallet'
import { ConflictError, ValidationError, AuthError } from '../../utils/errors'

const TTL_MS = 5 * 60 * 1000

export async function agentChallengeHandler(req: AuthenticatedRequest & { body: { wallet_address?: string } }, res: Response) {
  const address = req.body.wallet_address
  if (!isStellarAccountAddress(address)) throw new ValidationError('INVALID_STELLAR_ACCOUNT', { code: 'invalid_stellar_account' })
  const challengeId = randomUUID()
  const nonce = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + TTL_MS).toISOString()
  await createAgentWalletChallenge({
    id: challengeId,
    tenantId: req.context!.tenantId,
    userId: req.user!.uid,
    address,
    nonce,
    expiresAt,
  })
  const challenge = JSON.stringify({
    purpose: 'agent-link',
    uid: req.user!.uid,
    walletAddress: address,
    tenant: req.context!.tenantId,
    nonce,
    expiresAt,
  })
  return res.status(200).json({ challengeId, challenge, expiresAt })
}

export async function linkAgentWalletHandler(req: AuthenticatedRequest & { body: { challengeId?: string; signature?: string; label?: string } }, res: Response) {
  const { challengeId, signature, label } = req.body
  if (!challengeId || !signature) throw new ValidationError('INVALID_AGENT_LINK', { code: 'invalid_agent_link' })
  if (!isUuid(challengeId)) throw new ValidationError('INVALID_AGENT_LINK', { code: 'invalid_challenge_id' })
  const challenge = await findAgentWalletChallenge(challengeId)
  if (!challenge || challenge.used_at) throw new ConflictError('CHALLENGE_ALREADY_USED_OR_UNKNOWN', { code: 'challenge_already_used_or_unknown' })
  if (challenge.user_id !== req.user!.uid) throw new AuthError('CHALLENGE_USER_MISMATCH', { code: 'challenge_user_mismatch' })
  if (new Date(challenge.expires_at).getTime() <= Date.now()) throw new AuthError('CHALLENGE_EXPIRED', { code: 'challenge_expired' })

  const message = JSON.stringify({
    purpose: 'agent-link',
    uid: challenge.user_id,
    walletAddress: challenge.wallet_address,
    tenant: challenge.tenant_id,
    nonce: challenge.nonce,
    expiresAt: new Date(challenge.expires_at).toISOString(),
  })
  if (!verifyStellarEd25519(message, signature, challenge.wallet_address)) {
    throw new AuthError('INVALID_AGENT_WALLET_SIGNATURE', { code: 'invalid_agent_wallet_signature' })
  }

  if (await userOwnsWallet(challenge.user_id, challenge.wallet_address)) throw new ConflictError('HUMAN_WALLET_CANNOT_BE_AGENT', { code: 'human_wallet_cannot_be_agent' })

  const link = await consumeChallengeAndLinkWallet({
    challengeId,
    userId: challenge.user_id,
    tenantId: challenge.tenant_id,
    label: label ?? null,
  })
  if (!link) throw new ConflictError('AGENT_WALLET_ALREADY_LINKED', { code: 'agent_wallet_already_linked' })
  return res.status(201).json(link)
}

export async function listAgentWalletsHandler(req: AuthenticatedRequest, res: Response) {
  const wallets = await listActiveAgentWallets(req.context!.tenantId, req.user!.uid)
  return res.status(200).json({ wallets })
}

export async function revokeAgentWalletHandler(req: AuthenticatedRequest & { params: { id: string } }, res: Response) {
  if (!isUuid(req.params.id)) throw new ValidationError('INVALID_AGENT_LINK', { code: 'invalid_link_id' })
  const link = await revokeAgentWallet(req.context!.tenantId, req.user!.uid, req.params.id)
  if (!link) throw new ConflictError('AGENT_WALLET_LINK_NOT_FOUND', { code: 'agent_wallet_link_not_found' })
  return res.status(200).json(link)
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}
