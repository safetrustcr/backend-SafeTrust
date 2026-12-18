import type { PoolClient } from 'pg'
import { pool } from '../db/pool'
import { logger } from '../middleware/logger'
import { stellarSignInUid } from '../lib/wallet-session'
import {
  clearPrimaryWallets,
  deleteWalletChallenge,
  findWalletChallenge,
  findWalletForUser,
  findWalletOwner,
  insertVerifiedWallet,
  listWalletsForUpdate,
  lockUserWallets,
  promoteOldestWallet,
  setPrimaryWallet,
  unlinkWallet,
  WalletChallengeRow,
  WalletRow,
} from '../repositories/wallet.repository'

export interface WalletChallengeContext {
  tenant: string
  domain: string
  network: string
}

export type VerifyWalletChallengeResult =
  | { kind: 'unknown' }
  | { kind: 'user-mismatch' }
  | { kind: 'expired' }
  | { kind: 'context-mismatch' }
  | { kind: 'invalid-signature' }
  | { kind: 'already-registered' }
  | { kind: 'verified'; address: string }

function challengeDate(challenge: WalletChallengeRow): Date {
  return challenge.expires_at instanceof Date
    ? challenge.expires_at
    : new Date(challenge.expires_at)
}

export async function verifyWalletChallenge(input: {
  /**
   * The account the challenge was issued to. Pass `null` for the wallet-only
   * sign-in flow, where the uid is derived from the challenged wallet itself
   * and is only known once the challenge row is read.
   */
  uid: string | null
  challengeId: string
  signature: string
  isPrimary: boolean
  context: WalletChallengeContext
  verifySignature: (message: string, signature: string, address: string) => boolean
  makeMessage: (input: {
    uid: string
    walletAddress: string
    tenant: string
    domain: string
    network: string
    nonce: string
    expiresAt: string
  }) => string
}): Promise<VerifyWalletChallengeResult> {
  const client = await pool.connect()
  let transactionOpen = false
  try {
    await client.query('BEGIN')
    transactionOpen = true
    const challenge = await findWalletChallenge(client, input.challengeId, input.context.tenant)
    if (!challenge) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return { kind: 'unknown' }
    }
    // Wallet-only sign-in passes no uid: the account is the deterministic
    // `stellar_<sha256(wallet)>` uid, so a challenge issued to a
    // Firebase-authenticated account can never mint a wallet session.
    const expectedUid = input.uid ?? stellarSignInUid(challenge.wallet_address)
    if (challenge.user_id !== expectedUid) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return { kind: 'user-mismatch' }
    }

    const expiresAt = challengeDate(challenge)
    if (expiresAt.getTime() <= Date.now()) {
      await deleteWalletChallenge(client, input.challengeId, input.context.tenant)
      await client.query('COMMIT')
      transactionOpen = false
      return { kind: 'expired' }
    }
    if (
      challenge.tenant_id !== input.context.tenant ||
      challenge.domain !== input.context.domain ||
      challenge.network !== input.context.network
    ) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return { kind: 'context-mismatch' }
    }

    const message = input.makeMessage({
      uid: challenge.user_id,
      walletAddress: challenge.wallet_address,
      tenant: challenge.tenant_id,
      domain: challenge.domain,
      network: challenge.network,
      nonce: challenge.nonce,
      expiresAt: expiresAt.toISOString(),
    })
    if (!input.verifySignature(message, input.signature, challenge.wallet_address)) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return { kind: 'invalid-signature' }
    }

    const existing = await findWalletOwner(client, challenge.wallet_address)
    if (existing && existing.user_id !== expectedUid) {
      await deleteWalletChallenge(client, input.challengeId, input.context.tenant)
      await client.query('COMMIT')
      transactionOpen = false
      return { kind: 'already-registered' }
    }
    if (!existing) {
      await insertVerifiedWallet(client, challenge.user_id, challenge.wallet_address, input.isPrimary)
    }
    await deleteWalletChallenge(client, input.challengeId, input.context.tenant)
    await client.query('COMMIT')
    transactionOpen = false
    return { kind: 'verified', address: challenge.wallet_address }
  } catch (error) {
    if (transactionOpen) await rollback(client)
    throw error
  } finally {
    client.release()
  }
}

/**
 * The sign-in uid a wallet-only challenge resolves to, or null when the
 * challenge is unknown. Wallet sign-in must provision the `users` row before
 * `verifyWalletChallenge` inserts the `user_wallets` row (FK on `users.id`).
 */
export async function findWalletSignInUid(
  challengeId: string,
  tenant: string
): Promise<string | null> {
  const client = await pool.connect()
  try {
    const challenge = await findWalletChallenge(client, challengeId, tenant)
    if (!challenge) return null
    const uid = stellarSignInUid(challenge.wallet_address)
    // Only challenges issued to the wallet's own sign-in uid can provision a
    // wallet-only account; a Firebase-account challenge returns null here and
    // is rejected as user-mismatch during verification.
    return challenge.user_id === uid ? uid : null
  } finally {
    client.release()
  }
}

async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK')
  } catch (error) {
    logger.error('wallet.transaction.rollback_failed', { error })
  }
}

export async function unlinkUserWallet(
  uid: string,
  address: string
): Promise<'not-found' | 'unlinked'> {
  const client = await pool.connect()
  let transactionOpen = false
  try {
    await client.query('BEGIN')
    transactionOpen = true
    const wasPrimary = await unlinkWallet(client, uid, address)
    if (wasPrimary === null) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return 'not-found'
    }
    if (wasPrimary) await promoteOldestWallet(client, uid)
    await client.query('COMMIT')
    transactionOpen = false
    return 'unlinked'
  } catch (error) {
    if (transactionOpen) await rollback(client)
    throw error
  } finally {
    client.release()
  }
}

export type SetPrimaryWalletResult =
  | { kind: 'not-found' }
  | { kind: 'updated'; wallets: WalletRow[] }

export async function makeWalletPrimary(
  uid: string,
  address: string
): Promise<SetPrimaryWalletResult> {
  const client = await pool.connect()
  let transactionOpen = false
  try {
    await client.query('BEGIN')
    transactionOpen = true
    await lockUserWallets(client, uid)
    const target = await findWalletForUser(client, uid, address)
    if (!target) {
      await client.query('ROLLBACK')
      transactionOpen = false
      return { kind: 'not-found' }
    }
    if (!target.is_primary) {
      await clearPrimaryWallets(client, uid)
      await setPrimaryWallet(client, uid, address)
    }
    const wallets = await listWalletsForUpdate(client, uid)
    await client.query('COMMIT')
    transactionOpen = false
    return { kind: 'updated', wallets }
  } catch (error) {
    if (transactionOpen) await rollback(client)
    throw error
  } finally {
    client.release()
  }
}
