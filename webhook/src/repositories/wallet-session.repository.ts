import type { PoolClient, QueryResultRow } from 'pg'
import { query } from '../db/pool'

export interface WalletSessionChallengeRow extends QueryResultRow {
  wallet_address: string
  tenant_id: string
  domain: string
  network: string
  nonce: string
  expires_at: Date | string
}

export async function createWalletSessionChallenge(input: {
  challengeId: string
  address: string
  tenantId: string
  domain: string
  network: string
  nonce: string
  expiresAt: string
}): Promise<void> {
  await query('DELETE FROM safetrust.wallet_session_challenges WHERE expires_at <= NOW()')
  await query(
    `INSERT INTO safetrust.wallet_session_challenges
      (challenge_id, wallet_address, tenant_id, domain, network, nonce, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.challengeId,
      input.address,
      input.tenantId,
      input.domain,
      input.network,
      input.nonce,
      input.expiresAt,
    ]
  )
}

/** Locks the challenge, so two requests cannot redeem it at the same time. */
export async function findWalletSessionChallenge(
  client: PoolClient,
  challengeId: string
): Promise<WalletSessionChallengeRow | null> {
  const result = await client.query<WalletSessionChallengeRow>(
    `SELECT wallet_address, tenant_id, domain, network, nonce, expires_at
     FROM safetrust.wallet_session_challenges WHERE challenge_id = $1 FOR UPDATE`,
    [challengeId]
  )
  return result.rows[0] ?? null
}

export async function deleteWalletSessionChallenge(
  client: PoolClient,
  challengeId: string
): Promise<void> {
  await client.query(
    'DELETE FROM safetrust.wallet_session_challenges WHERE challenge_id = $1',
    [challengeId]
  )
}

/** Serializes sign-ins of one wallet until the transaction ends. */
export async function lockWalletSignIn(client: PoolClient, address: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`wallet-session:${address}`])
}

/** Whether someone's account already uses this wallet as an agent wallet or as its own sign-in. */
export async function isWalletClaimedByPerson(
  client: PoolClient,
  address: string,
  humanUid: string
): Promise<boolean> {
  const result = await client.query<{ claimed: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM safetrust.agent_wallet_links WHERE wallet_address = $1 AND status = 'active'
     ) OR EXISTS (
       SELECT 1 FROM safetrust.users WHERE id = $2 OR firebase_uid = $2
     ) AS claimed`,
    [address, humanUid]
  )
  return result.rows[0]?.claimed === true
}

/**
 * Creates the agent's account with the guest role. users.email is required and
 * unique but a wallet has none, so it gets an address under the reserved
 * `.invalid` domain, which can never receive mail.
 */
export async function createWalletSessionUser(client: PoolClient, uid: string): Promise<void> {
  await client.query(
    `INSERT INTO safetrust.users (id, firebase_uid, email, last_seen)
     VALUES ($1, $1, $2, NOW())`,
    [uid, `${uid}@wallet.safetrust.invalid`]
  )
  const role = await client.query(
    `INSERT INTO safetrust.user_roles (user_id, role_id)
     SELECT $1, id FROM safetrust.roles WHERE name = 'guest'`,
    [uid]
  )
  if (role.rowCount !== 1) throw new Error('The guest role is missing from safetrust.roles')
}

export async function touchWalletSessionUser(client: PoolClient, uid: string): Promise<void> {
  await client.query('UPDATE safetrust.users SET last_seen = NOW() WHERE id = $1', [uid])
}
