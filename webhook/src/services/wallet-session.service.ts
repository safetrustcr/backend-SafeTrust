import type { PoolClient } from 'pg'
import { withTransaction } from '../db/pool'
import { signInUid, verifyStellarEd25519 } from '../lib/stellar-wallet'
import { findUserByUid, listUserRoles } from '../repositories/user.repository'
import { findWalletOwner, insertVerifiedWallet } from '../repositories/wallet.repository'
import {
  createWalletSessionUser,
  deleteWalletSessionChallenge,
  findWalletSessionChallenge,
  isWalletClaimedByPerson,
  lockWalletSignIn,
  touchWalletSessionUser,
} from '../repositories/wallet-session.repository'

/**
 * Differs from the purposes of the wallet-linking and agent-link challenges, so
 * a signature made for one of them never verifies here, or the reverse.
 */
export const WALLET_SESSION_PURPOSE = 'SafeTrust agent sign-in'

export interface WalletSessionMessageInput {
  walletAddress: string
  tenant: string
  domain: string
  network: string
  nonce: string
  expiresAt: string
}

export function walletSessionMessage(input: WalletSessionMessageInput): string {
  return JSON.stringify({
    purpose: WALLET_SESSION_PURPOSE,
    walletAddress: input.walletAddress,
    tenant: input.tenant,
    domain: input.domain,
    network: input.network,
    nonce: input.nonce,
    expiresAt: input.expiresAt,
  })
}

type OpenAccountResult =
  | { kind: 'wallet-in-use' }
  | { kind: 'role-not-allowed' }
  | { kind: 'signed-in'; uid: string; address: string }

export type RedeemWalletSessionResult =
  | { kind: 'unknown' }
  | { kind: 'expired' }
  | { kind: 'context-mismatch' }
  | { kind: 'invalid-signature' }
  | OpenAccountResult

/**
 * Verifies a signed challenge, consumes it, and finds or creates the wallet's
 * account in the same transaction.
 */
export async function redeemWalletSessionChallenge(input: {
  challengeId: string
  signature: string
  context: { tenant: string; domain: string; network: string }
}): Promise<RedeemWalletSessionResult> {
  return withTransaction(async (client) => {
    const challenge = await findWalletSessionChallenge(client, input.challengeId)
    if (!challenge) return { kind: 'unknown' }

    const expiresAt = new Date(challenge.expires_at)
    if (expiresAt.getTime() <= Date.now()) {
      await deleteWalletSessionChallenge(client, input.challengeId)
      return { kind: 'expired' }
    }
    if (
      challenge.tenant_id !== input.context.tenant ||
      challenge.domain !== input.context.domain ||
      challenge.network !== input.context.network
    ) {
      return { kind: 'context-mismatch' }
    }

    const message = walletSessionMessage({
      walletAddress: challenge.wallet_address,
      tenant: challenge.tenant_id,
      domain: challenge.domain,
      network: challenge.network,
      nonce: challenge.nonce,
      expiresAt: expiresAt.toISOString(),
    })
    if (!verifyStellarEd25519(message, input.signature, challenge.wallet_address)) {
      return { kind: 'invalid-signature' }
    }

    await deleteWalletSessionChallenge(client, input.challengeId)
    return openAccount(client, challenge.wallet_address)
  })
}

async function openAccount(client: PoolClient, address: string): Promise<OpenAccountResult> {
  const uid = signInUid('agent', address)
  await lockWalletSignIn(client, address)

  // A wallet that belongs to a person is refused: opening that account would
  // give anyone holding the wallet key access to all of it.
  const owner = await findWalletOwner(client, address)
  if (owner && owner.user_id !== uid) return { kind: 'wallet-in-use' }
  if (await isWalletClaimedByPerson(client, address, signInUid('human', address))) {
    return { kind: 'wallet-in-use' }
  }

  if (await findUserByUid(uid, client)) {
    // Never hand out a session that can do more, or was stripped of its role.
    const roles = await listUserRoles(uid, false, client)
    if (roles.length !== 1 || roles[0] !== 'guest') return { kind: 'role-not-allowed' }
    await touchWalletSessionUser(client, uid)
  } else {
    await createWalletSessionUser(client, uid)
  }
  if (!owner) await insertVerifiedWallet(client, uid, address, true)

  return { kind: 'signed-in', uid, address }
}
