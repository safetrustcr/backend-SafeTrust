import { query } from '../../db/pool'
import { findFirebaseUidById, syncUser } from '../user.repository'

jest.mock('../../db/pool', () => ({ query: jest.fn() }))

describe('syncUser repository', () => {
  beforeEach(() => jest.clearAllMocks())

  it('reconciles an existing row before trying the insert', async () => {
    const user = {
      id: 'legacy-id',
      firebase_uid: 'firebase-user',
      email: 'user@example.com',
      last_seen: new Date('2026-10-21T06:00:00.000Z'),
    }
    ;(query as jest.Mock).mockResolvedValueOnce({ rows: [user] })

    await expect(syncUser('firebase-user', 'user@example.com')).resolves.toEqual(user)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE safetrust.users'),
      ['firebase-user', 'user@example.com']
    )
  })

  it('keeps the stored email when the token has none', async () => {
    const user = { id: 'agent_1', firebase_uid: 'agent_1', email: 'agent_1@wallet.invalid' }
    ;(query as jest.Mock).mockResolvedValueOnce({ rows: [user] })

    await expect(syncUser('agent_1', undefined)).resolves.toEqual(user)
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('email = COALESCE($2, email)'),
      ['agent_1', undefined]
    )
  })

  it('recovers a concurrent insert from the existing-user fallback query', async () => {
    const user = {
      id: 'firebase-user',
      firebase_uid: 'firebase-user',
      email: 'user@example.com',
      last_seen: new Date('2026-10-21T06:00:00.000Z'),
    }
    ;(query as jest.Mock)
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('unique constraint'))
      .mockResolvedValueOnce({ rows: [user] })

    await expect(syncUser('firebase-user', 'user@example.com')).resolves.toEqual(user)
    expect(query).toHaveBeenCalledTimes(3)
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('WHERE id = $1 OR firebase_uid = $1'),
      ['firebase-user']
    )
  })
})

describe('findFirebaseUidById', () => {
  beforeEach(() => jest.clearAllMocks())

  it('looks up the Firebase UID by the database id', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({ rows: [{ firebase_uid: 'firebase-user' }] })

    await expect(findFirebaseUidById('legacy-id')).resolves.toBe('firebase-user')
    expect(query).toHaveBeenCalledWith(
      'SELECT firebase_uid FROM safetrust.users WHERE id = $1 LIMIT 1',
      ['legacy-id']
    )
  })

  it('returns null when the id has no user row', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({ rows: [] })

    await expect(findFirebaseUidById('missing-id')).resolves.toBeNull()
  })
})
