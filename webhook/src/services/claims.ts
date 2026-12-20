import { getApp } from 'firebase-admin/app'
import { findFirebaseUidById, listUserRoles } from '../repositories/user.repository'
import { withTransaction } from '../db/pool'

const CLAIMS_KEY = 'https://hasura.io/jwt/claims'
const PRECEDENCE = ['admin', 'host', 'guest']
const CLAIMS_LOCK_TIMEOUT = '5s'
const pendingClaims = new Map<string, Promise<unknown>>()

export interface SyncClaimsOptions {
  firebaseUid?: string
  userRoles?: string[]
  tokenClaims?: unknown
}

async function serializeClaims<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const previous = pendingClaims.get(userId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(fn)
  pendingClaims.set(userId, current)
  try {
    return await current
  } finally {
    if (pendingClaims.get(userId) === current) pendingClaims.delete(userId)
  }
}

function firebaseAdminConfigured(): boolean {
  try {
    getApp()
    return true
  } catch {
    return false
  }
}

async function getFirebaseAuth() {
  const { getAuth } = await import('firebase-admin/auth')
  return getAuth()
}

export async function syncClaims(
  userId: string,
  options: SyncClaimsOptions = {}
): Promise<boolean> {
  if (!firebaseAdminConfigured()) return false

  return serializeClaims(userId, () =>
    withTransaction(async (client) => {
      await client.query(`SET LOCAL lock_timeout = '${CLAIMS_LOCK_TIMEOUT}'`)
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`claims-sync:${userId}`])

      const roles = options.userRoles ?? (await listUserRoles(userId, true, client))
      const firebaseUid = options.firebaseUid ?? (await findFirebaseUidById(userId, client))
      if (!firebaseUid) return false

      const highestRole = PRECEDENCE.find((role) => roles.includes(role)) || 'guest'
      const allowedRoles = roles.includes('guest') ? roles : [...roles, 'guest']
      const hasuraClaims = {
        'x-hasura-default-role': highestRole,
        'x-hasura-allowed-roles': allowedRoles,
        'x-hasura-user-id': userId,
        // Hotel users are keyed by Firebase UID, which can differ from userId
        // for reconciled legacy accounts; hotel_industry rules match on this.
        'x-hasura-firebase-uid': firebaseUid,
      }

      const auth = await getFirebaseAuth()
      const customClaims = (await auth.getUser(firebaseUid)).customClaims ?? {}
      const storedClaimsMatch =
        JSON.stringify(customClaims[CLAIMS_KEY]) === JSON.stringify(hasuraClaims)
      const tokenClaimsStale =
        options.tokenClaims !== undefined &&
        JSON.stringify(options.tokenClaims) !== JSON.stringify(hasuraClaims)

      if (!storedClaimsMatch) {
        await auth.setCustomUserClaims(firebaseUid, {
          ...customClaims,
          [CLAIMS_KEY]: hasuraClaims,
        })
        return true
      }

      return tokenClaimsStale
    })
  )
}

export async function getHighestRole(uid: string, userRoles?: string[]): Promise<string> {
  const roles = userRoles ?? (await listUserRoles(uid))

  return PRECEDENCE.find((role) => roles.includes(role)) || 'guest'
}
