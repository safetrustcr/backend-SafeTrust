import { getApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { findFirebaseUidById, listUserRoles } from '../../repositories/user.repository'
import { syncClaims } from '../claims'
import { withTransaction } from '../db'

jest.mock('firebase-admin/app', () => ({ getApp: jest.fn() }))
jest.mock('firebase-admin/auth', () => ({ getAuth: jest.fn() }))
jest.mock('../../repositories/user.repository', () => ({
  findFirebaseUidById: jest.fn(),
  listUserRoles: jest.fn(),
}))
jest.mock('../db', () => ({ withTransaction: jest.fn() }))

const CLAIMS_KEY = 'https://hasura.io/jwt/claims'
const getUser = jest.fn()
const setCustomUserClaims = jest.fn()
const lockQuery = jest.fn()

function claims(userId: string, defaultRole: string, allowedRoles: string[]) {
  return {
    [CLAIMS_KEY]: {
      'x-hasura-default-role': defaultRole,
      'x-hasura-allowed-roles': allowedRoles,
      'x-hasura-user-id': userId,
    },
  }
}

describe('syncClaims', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getApp as jest.Mock).mockReturnValue({})
    ;(getAuth as jest.Mock).mockReturnValue({ getUser, setCustomUserClaims })
    getUser.mockResolvedValue({ customClaims: {} })
    setCustomUserClaims.mockResolvedValue(undefined)
    lockQuery.mockResolvedValue({ rows: [] })
    ;(withTransaction as jest.Mock).mockImplementation((fn) => fn({ query: lockQuery }))
    ;(findFirebaseUidById as jest.Mock).mockResolvedValue('firebase-uid-1')
    ;(listUserRoles as jest.Mock).mockResolvedValue([])
  })

  it('gives a user with no roles the guest claim for the database id', async () => {
    const updated = await syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })

    expect(updated).toBe(true)
    expect(lockQuery).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['claims-sync:db-user-1']
    )
    expect(listUserRoles).toHaveBeenCalledWith('db-user-1', true, { query: lockQuery })
    expect(getUser).toHaveBeenCalledWith('firebase-uid-1')
    expect(setCustomUserClaims).toHaveBeenCalledWith(
      'firebase-uid-1',
      claims('db-user-1', 'guest', ['guest'])
    )
  })

  it('gives a host the host default role and host/guest allowed roles', async () => {
    ;(listUserRoles as jest.Mock).mockResolvedValue(['host'])

    const updated = await syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })

    expect(updated).toBe(true)
    expect(setCustomUserClaims).toHaveBeenCalledWith(
      'firebase-uid-1',
      claims('db-user-1', 'host', ['host', 'guest'])
    )
  })

  it('skips the Firebase write when the claims are already identical', async () => {
    ;(listUserRoles as jest.Mock).mockResolvedValue(['host'])
    getUser.mockResolvedValue({
      customClaims: claims('db-user-1', 'host', ['host', 'guest']),
    })

    const updated = await syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })

    expect(updated).toBe(false)
    expect(setCustomUserClaims).not.toHaveBeenCalled()
  })

  it('rewrites claims when roles change and preserves other custom claims', async () => {
    ;(listUserRoles as jest.Mock).mockResolvedValue(['host'])
    getUser.mockResolvedValue({
      customClaims: { tenant: 'safetrust', ...claims('db-user-1', 'guest', ['guest']) },
    })

    const updated = await syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })

    expect(updated).toBe(true)
    expect(setCustomUserClaims).toHaveBeenCalledWith('firebase-uid-1', {
      tenant: 'safetrust',
      ...claims('db-user-1', 'host', ['host', 'guest']),
    })
  })

  it('resolves the Firebase UID from the database id when not provided', async () => {
    const updated = await syncClaims('db-user-1')

    expect(updated).toBe(true)
    expect(findFirebaseUidById).toHaveBeenCalledWith('db-user-1', { query: lockQuery })
    expect(getUser).toHaveBeenCalledWith('firebase-uid-1')
    expect(setCustomUserClaims).toHaveBeenCalledWith(
      'firebase-uid-1',
      claims('db-user-1', 'guest', ['guest'])
    )
  })

  it('does not write claims when the database id has no Firebase UID', async () => {
    ;(findFirebaseUidById as jest.Mock).mockResolvedValue(null)

    const updated = await syncClaims('db-user-1')

    expect(updated).toBe(false)
    expect(getAuth).not.toHaveBeenCalled()
    expect(setCustomUserClaims).not.toHaveBeenCalled()
  })

  it('waits for the per-user lock before reading roles or claims', async () => {
    let releaseLock: () => void = () => undefined
    lockQuery.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLock = () => resolve({ rows: [] })
        })
    )

    const pending = syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(listUserRoles).not.toHaveBeenCalled()
    expect(getUser).not.toHaveBeenCalled()

    releaseLock()
    await pending

    expect(listUserRoles).toHaveBeenCalled()
    expect(getUser).toHaveBeenCalled()
  })

  it('skips Firebase when the admin app is not configured', async () => {
    ;(getApp as jest.Mock).mockImplementation(() => {
      throw new Error('no default app')
    })

    const updated = await syncClaims('db-user-1')

    expect(updated).toBe(false)
    expect(withTransaction).not.toHaveBeenCalled()
    expect(listUserRoles).not.toHaveBeenCalled()
  })
})
