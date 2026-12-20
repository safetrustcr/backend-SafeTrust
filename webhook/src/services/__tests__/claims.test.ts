import { getApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { findFirebaseUidById, listUserRoles } from '../../repositories/user.repository'
import { syncClaims } from '../claims'
import { withTransaction } from '../../db/pool'

jest.mock('firebase-admin/app', () => ({ getApp: jest.fn() }))
jest.mock('firebase-admin/auth', () => ({ getAuth: jest.fn() }))
jest.mock('../../repositories/user.repository', () => ({
  findFirebaseUidById: jest.fn(),
  listUserRoles: jest.fn(),
}))
jest.mock('../../db/pool', () => ({ withTransaction: jest.fn() }))

const CLAIMS_KEY = 'https://hasura.io/jwt/claims'
const getUser = jest.fn()
const setCustomUserClaims = jest.fn()
const lockQuery = jest.fn()

function claims(
  userId: string,
  defaultRole: string,
  allowedRoles: string[],
  firebaseUid = 'firebase-uid-1'
) {
  return {
    [CLAIMS_KEY]: {
      'x-hasura-default-role': defaultRole,
      'x-hasura-allowed-roles': allowedRoles,
      'x-hasura-user-id': userId,
      'x-hasura-firebase-uid': firebaseUid,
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
    expect(lockQuery).toHaveBeenCalledWith("SET LOCAL lock_timeout = '5s'")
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

  it('signals a token refresh when stored claims are current but the token is stale', async () => {
    ;(listUserRoles as jest.Mock).mockResolvedValue(['host'])
    getUser.mockResolvedValue({
      customClaims: claims('db-user-1', 'host', ['host', 'guest']),
    })

    const updated = await syncClaims('db-user-1', {
      firebaseUid: 'firebase-uid-1',
      tokenClaims: claims('db-user-1', 'guest', ['guest'])[CLAIMS_KEY],
    })

    expect(updated).toBe(true)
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
    lockQuery.mockImplementation((sql: string) => {
      if (sql === 'SELECT pg_advisory_xact_lock(hashtext($1))') {
        return new Promise((resolve) => {
          releaseLock = () => resolve({ rows: [] })
        })
      }
      return Promise.resolve({ rows: [] })
    })

    const pending = syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(listUserRoles).not.toHaveBeenCalled()
    expect(getUser).not.toHaveBeenCalled()

    releaseLock()
    await pending

    expect(listUserRoles).toHaveBeenCalled()
    expect(getUser).toHaveBeenCalled()
  })

  it('serializes concurrent syncs for the same user before acquiring a client', async () => {
    let releaseTransaction: () => void = () => undefined
    let transactionStarted: () => void = () => undefined
    const started = new Promise<void>((resolve) => {
      transactionStarted = resolve
    })

    ;(withTransaction as jest.Mock).mockImplementationOnce(
      (fn: (client: { query: typeof lockQuery }) => Promise<boolean>) => {
        transactionStarted()
        return new Promise((resolve) => {
          releaseTransaction = () => resolve(fn({ query: lockQuery }))
        })
      }
    )

    const first = syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })
    await started

    const second = syncClaims('db-user-1', { firebaseUid: 'firebase-uid-1' })
    await new Promise((resolve) => setImmediate(resolve))

    expect(withTransaction).toHaveBeenCalledTimes(1)

    releaseTransaction()
    await Promise.all([first, second])

    expect(withTransaction).toHaveBeenCalledTimes(2)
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
