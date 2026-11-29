import { getApp } from 'firebase-admin/app'
import { findFirebaseUidById, listUserRoles } from '../repositories/user.repository'
import { withTransaction } from './db'

const CLAIMS_KEY = 'https://hasura.io/jwt/claims'
const PRECEDENCE = ['admin', 'host', 'guest']

export interface SyncClaimsOptions {
  firebaseUid?: string
  userRoles?: string[]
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

  return withTransaction(async (client) => {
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
    }

    const auth = await getFirebaseAuth()
    const customClaims = (await auth.getUser(firebaseUid)).customClaims ?? {}
    if (JSON.stringify(customClaims[CLAIMS_KEY]) === JSON.stringify(hasuraClaims)) {
      return false
    }

    await auth.setCustomUserClaims(firebaseUid, {
      ...customClaims,
      [CLAIMS_KEY]: hasuraClaims,
    })
    return true
  })
}

export async function getHighestRole(uid: string, userRoles?: string[]): Promise<string> {
  const roles = userRoles ?? (await listUserRoles(uid))

  return PRECEDENCE.find((role) => roles.includes(role)) || 'guest'
}
