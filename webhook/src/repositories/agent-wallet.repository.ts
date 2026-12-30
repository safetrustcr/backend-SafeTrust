import type { QueryResultRow } from 'pg'
import { query } from '../db/pool'

export interface AgentWalletChallengeRow extends QueryResultRow {
  id: string
  tenant_id: string
  user_id: string
  wallet_address: string
  nonce: string
  expires_at: Date
  used_at: Date | null
}

export async function createAgentWalletChallenge(input: {
  id: string
  tenantId: string
  userId: string
  address: string
  nonce: string
  expiresAt: string
}): Promise<void> {
  await query(
    `INSERT INTO safetrust.agent_wallet_challenges (id, tenant_id, user_id, wallet_address, nonce, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.id, input.tenantId, input.userId, input.address, input.nonce, input.expiresAt],
  )
}

export async function findAgentWalletChallenge(id: string): Promise<AgentWalletChallengeRow | null> {
  const result = await query<AgentWalletChallengeRow>(
    `SELECT * FROM safetrust.agent_wallet_challenges WHERE id = $1`,
    [id],
  )
  return result.rows[0] ?? null
}

export async function userOwnsWallet(userId: string, address: string): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM safetrust.user_wallets WHERE user_id = $1 AND wallet_address = $2 LIMIT 1`,
    [userId, address],
  )
  return result.rows.length > 0
}

/** Uses up the challenge and links its wallet in one statement; null when nothing was linked. */
export async function consumeChallengeAndLinkWallet(input: {
  challengeId: string
  userId: string
  tenantId: string
  label: string | null
}): Promise<QueryResultRow | null> {
  const result = await query(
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
    [input.challengeId, input.userId, input.tenantId, input.label],
  )
  return result.rows[0] ?? null
}

export async function listActiveAgentWallets(tenantId: string, userId: string): Promise<QueryResultRow[]> {
  const result = await query(
    `SELECT * FROM safetrust.agent_wallet_links WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' ORDER BY created_at DESC`,
    [tenantId, userId],
  )
  return result.rows
}

export async function revokeAgentWallet(
  tenantId: string,
  userId: string,
  linkId: string,
): Promise<QueryResultRow | null> {
  const result = await query(
    `UPDATE safetrust.agent_wallet_links SET status = 'revoked', revoked_at = now()
     WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND status = 'active'
     RETURNING *`,
    [tenantId, userId, linkId],
  )
  return result.rows[0] ?? null
}
