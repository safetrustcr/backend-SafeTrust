'use strict'

/**
 * @file webhook/src/lib/stellar-wallet.ts
 * @description Stellar account-address validation and the Ed25519 check for
 * the wallet ownership challenge, on `@stellar/stellar-sdk`.
 *
 * Ported from the former Rust `crates/stellar-utils` addon; its test vectors
 * live on in `lib/__tests__/stellar-wallet.test.ts`. Neither function throws:
 * malformed input of any kind returns `false`.
 */

import { createHash } from 'node:crypto'
import { Keypair, StrKey } from '@stellar/stellar-sdk'

const SIGNATURE_HEX = /^[0-9a-fA-F]{128}$/

/**
 * Whether `address` is a Stellar account address: a `G…` strkey whose version
 * byte and CRC16 checksum both check out. Contract (`C…`), muxed (`M…`),
 * secret-seed and other strkey types are rejected.
 */
export function isStellarAccountAddress(address: unknown): address is string {
  if (typeof address !== 'string') return false
  try {
    return StrKey.isValidEd25519PublicKey(address)
  } catch {
    return false
  }
}

/**
 * Verify an Ed25519 signature over `message` against a Stellar account.
 *
 * - `message`      — the exact text that was signed, hashed as its UTF-8 bytes.
 * - `signatureHex` — the 64-byte signature, hex-encoded (128 characters).
 * - `address`      — the signer's `G…` account address.
 *
 * `Keypair.verify` runs RFC 8032 verification in strict mode: it rejects
 * non-canonical encodings, `S >= L` and small-order public keys.
 */
export function verifyStellarEd25519(
  message: unknown,
  signatureHex: unknown,
  address: unknown
): boolean {
  if (typeof message !== 'string') return false
  if (typeof signatureHex !== 'string' || !SIGNATURE_HEX.test(signatureHex)) return false
  if (!isStellarAccountAddress(address)) return false
  try {
    const data = Buffer.from(message, 'utf8')
    const signature = Buffer.from(signatureHex, 'hex')
    return Keypair.fromPublicKey(address).verify(data, signature)
  } catch {
    return false
  }
}

const SIGN_IN_UID_PREFIXES = {
  /** A person who signed in to the website with this wallet. */
  human: 'stellar_',
  /** An agent that signed in with only this wallet (issue #923). */
  agent: 'agent_',
} as const

/**
 * Firebase UID of the account a wallet signs in to. People and agents have
 * separate prefixes, so an agent sign-in can never open a person's account.
 */
export function signInUid(kind: keyof typeof SIGN_IN_UID_PREFIXES, address: string): string {
  return SIGN_IN_UID_PREFIXES[kind] + createHash('sha256').update(address).digest('hex')
}

/**
 * Whether this is the agent's own account, opened by signing in with `wallet`,
 * as opposed to an agent acting on a person's account.
 */
export function isAgentOwnAccount(uid: string, wallet: string | null | undefined): boolean {
  return Boolean(wallet) && uid === signInUid('agent', wallet!)
}
