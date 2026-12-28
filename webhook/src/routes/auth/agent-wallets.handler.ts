import { randomBytes, randomUUID } from 'node:crypto'
import { Response } from 'express'
import { AuthenticatedRequest } from '../../middleware/auth.middleware'
import { query } from '../../db/pool'
import { isStellarAccountAddress, verifyStellarEd25519 } from '../../lib/stellar-wallet'
import { ConflictError, ValidationError, AuthError } from '../../utils/errors'

const TTL_MS = 5 * 60 * 1000

export async function agentChallengeHandler(req: AuthenticatedRequest & { body: { wallet_address?: string } }, res: Response) {
  const address = req.body.wallet_address
  if (!isStellarAccountAddress(address)) throw new ValidationError('INVALID_STELLAR_ACCOUNT', { code: 'invalid_stellar_account' })
  const challengeId = randomUUID()
  const nonce = randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + TTL_MS).toISOString()
  await query(
    `INSERT INTO safetrust.agent_wallet_challenges (id, tenant_id, user_id, wallet_address, nonce, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [challengeId, req.context!.tenantId, req.user!.uid, address, nonce, expiresAt],
  )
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
  const result = await query<{
    id: string; tenant_id: string; user_id: string; wallet_address: string; nonce: string; expires_at: Date; used_at: Date | null
  }>(
    `SELECT * FROM safetrust.agent_wallet_challenges WHERE id = $1`,
    [challengeId],
  )
  const challenge = result.rows[0]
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

  const humanWallet = await query(
    `SELECT 1 FROM safetrust.user_wallets WHERE user_id = $1 AND wallet_address = $2 LIMIT 1`,
    [challenge.user_id, challenge.wallet_address],
  )
  if (humanWallet.rows.length > 0) throw new ConflictError('HUMAN_WALLET_CANNOT_BE_AGENT', { code: 'human_wallet_cannot_be_agent' })

  const link = await query(
    `WITH consumed AS (
       UPDATE safetrust.agent_wallet_challenges
       SET used_at = now()
       WHERE id = $1 AND used_at IS NULL
         AND user_id = $2 AND tenant_id = $3
         AND expires_at > now()
       RETURNING tenant_id, user_id, wallet_address
     ), created AS (
       INSERT INTO safetrust.agent_wallet_links (tenant_id, user_id, wallet_address, label, status)
       SELECT tenant_id, user_id, wallet_address, $4, 'active'
       FROM consumed
       WHERE NOT EXISTS (
         SELECT 1 FROM safetrust.user_wallets
         WHERE user_id = consumed.user_id AND wallet_address = consumed.wallet_address
       )
       ON CONFLICT (wallet_address) WHERE status = 'active' DO NOTHING
       RETURNING *
     )
     SELECT * FROM created`,
    [challengeId, challenge.user_id, challenge.tenant_id, label ?? null],
  )
  if (!link.rows.length) throw new ConflictError('AGENT_WALLET_ALREADY_LINKED', { code: 'agent_wallet_already_linked' })
  return res.status(201).json(link.rows[0])
}

export async function listAgentWalletsHandler(req: AuthenticatedRequest, res: Response) {
  const result = await query(
    `SELECT * FROM safetrust.agent_wallet_links WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY created_at DESC`,
    [req.context!.tenantId, req.user!.uid],
  )
  return res.status(200).json({ wallets: result.rows })
}

export async function revokeAgentWalletHandler(req: AuthenticatedRequest & { params: { id: string } }, res: Response) {
  if (!isUuid(req.params.id)) throw new ValidationError('INVALID_AGENT_LINK', { code: 'invalid_link_id' })
  const result = await query(
    `UPDATE safetrust.agent_wallet_links SET status = 'revoked', revoked_at = now()
     WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND status = 'active'
     RETURNING *`,
    [req.context!.tenantId, req.user!.uid, req.params.id],
  )
  if (!result.rows.length) throw new ConflictError('AGENT_WALLET_LINK_NOT_FOUND', { code: 'agent_wallet_link_not_found' })
  return res.status(200).json(result.rows[0])
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}
