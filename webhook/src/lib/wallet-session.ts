'use strict'

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { readSecret } from '../config/secrets'

/**
 * Wallet-only session tokens for agents that authenticate with nothing but a
 * Stellar keypair (no Firebase account, no email).
 *
 * A token is issued only after the wallet-challenge signature check proves
 * key ownership. It is an HMAC-SHA256-signed compact token with the `wlt1.`
 * prefix so `authMiddleware` can route it away from Firebase verification.
 * The signing secret comes from `WALLET_SESSION_SECRET` (or
 * `WALLET_SESSION_SECRET_FILE`); without it no token can be issued or
 * verified, so the feature fails closed.
 */

export const WALLET_SESSION_TOKEN_PREFIX = 'wlt1.'

const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60 // 7 days

export interface WalletSessionClaims {
  uid: string
  walletAddress: string
  tenantId: string
  /** Expiry as a Unix timestamp in seconds. */
  expiresAt: number
}

export function isWalletSessionToken(token: string): boolean {
  return token.startsWith(WALLET_SESSION_TOKEN_PREFIX)
}

/**
 * The deterministic uid for a wallet-only account: `stellar_<sha256(address)>`.
 * This is the same derivation `signInWalletFor`/`isSignInWallet` use to
 * recognize the sign-in wallet of a wallet-authenticated user.
 */
export function stellarSignInUid(walletAddress: string): string {
  const hash = createHash('sha256').update(walletAddress).digest('hex')
  return `stellar_${hash}`
}

function sessionSecret(): string | null {
  return readSecret('WALLET_SESSION_SECRET') ?? null
}

function sessionTtlSeconds(): number {
  const raw = Number(process.env.WALLET_SESSION_TTL_SECONDS)
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_TTL_SECONDS
}

export function walletSessionConfigured(): boolean {
  return sessionSecret() !== null
}

export function issueWalletSessionToken(input: {
  uid: string
  walletAddress: string
  tenantId: string
}): string | null {
  const key = sessionSecret()
  if (!key) return null

  const payload = {
    uid: input.uid,
    wallet: input.walletAddress,
    tenant: input.tenantId,
    exp: Math.floor(Date.now() / 1000) + sessionTtlSeconds(),
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', key)
    .update(`${WALLET_SESSION_TOKEN_PREFIX}${body}`)
    .digest('base64url')
  return `${WALLET_SESSION_TOKEN_PREFIX}${body}.${signature}`
}

export function verifyWalletSessionToken(token: string): WalletSessionClaims | null {
  if (!isWalletSessionToken(token)) return null
  const key = sessionSecret()
  if (!key) return null

  const rest = token.slice(WALLET_SESSION_TOKEN_PREFIX.length)
  const dot = rest.lastIndexOf('.')
  if (dot <= 0 || dot === rest.length - 1) return null
  const body = rest.slice(0, dot)
  const signature = rest.slice(dot + 1)

  const expected = createHmac('sha256', key)
    .update(`${WALLET_SESSION_TOKEN_PREFIX}${body}`)
    .digest()
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (
    typeof payload?.uid !== 'string' ||
    typeof payload?.wallet !== 'string' ||
    typeof payload?.exp !== 'number' ||
    payload.exp * 1000 <= Date.now()
  ) {
    return null
  }

  return {
    uid: payload.uid,
    walletAddress: payload.wallet,
    tenantId: typeof payload.tenant === 'string' ? payload.tenant : '',
    expiresAt: payload.exp,
  }
}
