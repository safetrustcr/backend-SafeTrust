import { authMiddleware, resolveSessionTenantId } from '../auth.middleware'
import { getAuth } from 'firebase-admin/auth'
import db from '../../db/pool'
import { signInUid } from '../../lib/stellar-wallet'

// Mock firebase-admin/auth
jest.mock('firebase-admin/auth', () => ({
  getAuth: jest.fn(),
}))

// Mock the db module so tests never hit a real Postgres connection.
jest.mock('../../db/pool', () => ({
  query: jest.fn(),
}))

describe('authMiddleware', () => {
  let req: any
  let res: any
  let next: jest.Mock

  beforeEach(() => {
    req = { headers: {} }
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    }
    next = jest.fn()
    jest.clearAllMocks()
    // Default: no roles assigned unless a test overrides.
    ;(db.query as jest.Mock).mockResolvedValue({ rows: [] })
  })

  it('should return 401 if Authorization header is missing', async () => {
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Unauthorized' }))
    expect(next).not.toHaveBeenCalled()
  })

  it('should return 401 if Authorization header is malformed', async () => {
    req.headers['authorization'] = 'Basic 12345'
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('should return 401 if token verification fails', async () => {
    req.headers['authorization'] = 'Bearer invalid-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockRejectedValue(new Error('Invalid token')),
    })

    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('should return 401 when Firebase reports a revoked ID token', async () => {
    req.headers['authorization'] = 'Bearer revoked-token'
    const verifyIdToken = jest.fn().mockRejectedValue(
      Object.assign(new Error('Token has been revoked'), { code: 'auth/id-token-revoked' })
    )
    ;(getAuth as jest.Mock).mockReturnValue({ verifyIdToken })

    await authMiddleware(req, res, next)

    expect(verifyIdToken).toHaveBeenCalledWith('revoked-token', true)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('should call next() and attach user with roles from user_roles if token is valid', async () => {
    const mockUser = { uid: '123', email: 'test@example.com', name: 'Test User' }
    req.headers['authorization'] = 'Bearer valid-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue(mockUser),
    })
    ;(db.query as jest.Mock).mockResolvedValue({ rows: [{ name: 'host' }] })

    await authMiddleware(req, res, next)
    expect(req.user).toMatchObject({
      uid: mockUser.uid,
      email: mockUser.email,
      name: mockUser.name,
      roles: ['host'],
      role: 'host',
    })
    expect(req.context).toEqual({
      // Every verified user token is labelled with the actor it speaks for,
      // so the exact-equality assertion has to carry that field too.
      actor: 'user',
      uid: mockUser.uid,
      tenantId: 'safetrust',
      roles: ['host'],
      email: mockUser.email,
    })
    expect(next).toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })


  it('exposes agent actor and wallet only from verified token claims', async () => {
    req.headers['authorization'] = 'Bearer agent-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        uid: 'agent-user',
        actor: 'agent',
        wallet: 'GAGENTWALLET',
      }),
    })
    ;(db.query as jest.Mock).mockResolvedValue({ rows: [{ id: 'active-link' }] })

    await authMiddleware(req, res, next)

    expect(req.context).toMatchObject({
      uid: 'agent-user',
      actor: 'agent',
      agentWallet: 'GAGENTWALLET',
    })
    expect(next).toHaveBeenCalled()
  })

  it('refuses an agent on another account without an active link', async () => {
    req.headers['authorization'] = 'Bearer agent-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      // The agent account of a different wallet is still another account.
      verifyIdToken: jest.fn().mockResolvedValue({
        uid: signInUid('agent', 'GOTHERWALLET'),
        actor: 'agent',
        wallet: 'GAGENTWALLET',
      }),
    })

    await authMiddleware(req, res, next)

    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('accepts a wallet sign-in session on its own account without a link', async () => {
    req.headers['authorization'] = 'Bearer agent-token'
    const uid = signInUid('agent', 'GAGENTWALLET')
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({ uid, actor: 'agent', wallet: 'GAGENTWALLET' }),
    })

    await authMiddleware(req, res, next)

    expect(req.context).toMatchObject({ uid, actor: 'agent', agentWallet: 'GAGENTWALLET' })
    expect(next).toHaveBeenCalled()
  })

  it('does not treat a wallet claim as an agent session without the verified actor claim', async () => {
    req.headers['authorization'] = 'Bearer user-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue({
        uid: 'regular-user',
        wallet: 'GSHOULDNOTBEAGENT',
      }),
    })

    await authMiddleware(req, res, next)

    expect(req.context).toMatchObject({ actor: 'user' })
    expect(req.context.agentWallet).toBeUndefined()
  })

  it('should immediately call next() and not re-authenticate when req.context is already present', async () => {
    req.context = {
      uid: 'already-authenticated-user',
      tenantId: 'safetrust',
      roles: ['admin'],
      email: 'admin@example.com',
    }

    await authMiddleware(req, res, next)

    expect(next).toHaveBeenCalled()
    expect(getAuth).not.toHaveBeenCalled()
    expect(db.query).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('should default role to guest when the verified user has no roles', async () => {
    const mockUser = { uid: '123', email: 'test@example.com', name: 'Test User' }
    req.headers['authorization'] = 'Bearer valid-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue(mockUser),
    })
    ;(db.query as jest.Mock).mockResolvedValue({ rows: [] })

    await authMiddleware(req, res, next)
    expect(req.user).toMatchObject({ roles: [], role: 'guest' })
    expect(next).toHaveBeenCalled()
  })

  it('should not let custom claims clobber role/roles from user_roles', async () => {
    // A stale/hostile `role` claim in the token must not override the DB lookup.
    const mockUser = { uid: '123', email: 'test@example.com', role: 'admin', roles: ['admin'] }
    req.headers['authorization'] = 'Bearer valid-token'
    ;(getAuth as jest.Mock).mockReturnValue({
      verifyIdToken: jest.fn().mockResolvedValue(mockUser),
    })
    ;(db.query as jest.Mock).mockResolvedValue({ rows: [{ name: 'guest' }] })

    await authMiddleware(req, res, next)
    expect(req.user).toMatchObject({ roles: ['guest'], role: 'guest' })
    expect(next).toHaveBeenCalled()
  })

  describe('session tenant', () => {
    function verifyAs(token: Record<string, unknown>) {
      req.headers['authorization'] = 'Bearer valid-token'
      ;(getAuth as jest.Mock).mockReturnValue({
        verifyIdToken: jest.fn().mockResolvedValue(token),
      })
    }

    it('takes the tenant from the verified Hasura claims', async () => {
      verifyAs({
        uid: '123',
        'https://hasura.io/jwt/claims': { 'x-hasura-tenant-id': 'hotel_industry' },
      })

      await authMiddleware(req, res, next)
      expect(req.context.tenantId).toBe('hotel_industry')
      expect(next).toHaveBeenCalled()
    })

    it('uses the platform tenant when the token has no tenant claim', async () => {
      verifyAs({ uid: '123' })

      await authMiddleware(req, res, next)
      expect(req.context.tenantId).toBe('safetrust')
      expect(next).toHaveBeenCalled()
    })

    it('rejects an x-tenant-id header that names another tenant', async () => {
      verifyAs({ uid: '123' })
      req.headers['x-tenant-id'] = 'hotel_industry'

      await authMiddleware(req, res, next)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(req.context).toBeUndefined()
      expect(next).not.toHaveBeenCalled()
    })

    it('accepts an x-tenant-id header that matches the session tenant', async () => {
      verifyAs({ uid: '123', tenant_id: 'hotel_industry' })
      req.headers['x-tenant-id'] = 'hotel_industry'

      await authMiddleware(req, res, next)
      expect(req.context.tenantId).toBe('hotel_industry')
      expect(next).toHaveBeenCalled()
    })

    it('resolves claims in order: Hasura namespace, tenant_id, Firebase tenant', () => {
      expect(resolveSessionTenantId({ firebase: { tenant: 'fb-tenant' } })).toBe('fb-tenant')
      expect(
        resolveSessionTenantId({ tenant_id: 'claim-tenant', firebase: { tenant: 'fb-tenant' } })
      ).toBe('claim-tenant')
      expect(
        resolveSessionTenantId({
          'https://hasura.io/jwt/claims': { 'x-hasura-tenant-id': 'hasura-tenant' },
          tenant_id: 'claim-tenant',
        })
      ).toBe('hasura-tenant')
      expect(resolveSessionTenantId({ tenant_id: '   ' })).toBe('safetrust')
    })
  })

  describe('mock-token bypass', () => {
    const OLD_ENV = process.env.NODE_ENV

    beforeEach(() => {
      process.env.NODE_ENV = 'test'
    })

    afterAll(() => {
      process.env.NODE_ENV = OLD_ENV
    })

    it('should attach roles from user_roles for the mock-token test uid', async () => {
      req.headers['authorization'] = 'Bearer mock-token'
      req.headers['x-test-uid'] = 'host-user-001'
      ;(db.query as jest.Mock).mockResolvedValue({ rows: [{ name: 'host' }] })

      await authMiddleware(req, res, next)
      expect(db.query).toHaveBeenCalledWith(expect.any(String), ['host-user-001'])
      expect(req.user).toMatchObject({
        uid: 'host-user-001',
        roles: ['host'],
        role: 'host',
      })
      expect(next).toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
    })

    it('should default role to guest for a mock-token user with no roles', async () => {
      req.headers['authorization'] = 'Bearer mock-token'
      req.headers['x-test-uid'] = 'no-role-user-001'
      ;(db.query as jest.Mock).mockResolvedValue({ rows: [] })

      await authMiddleware(req, res, next)
      expect(req.user).toMatchObject({ roles: [], role: 'guest' })
      expect(next).toHaveBeenCalled()
    })

    it('should reject mock-token outside the test environment', async () => {
      process.env.NODE_ENV = 'production'
      req.headers['authorization'] = 'Bearer mock-token'

      await authMiddleware(req, res, next)
      expect(res.status).toHaveBeenCalledWith(401)
      expect(next).not.toHaveBeenCalled()
    })
  })
})
