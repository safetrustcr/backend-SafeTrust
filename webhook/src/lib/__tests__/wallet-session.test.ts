import { createHash, createHmac } from 'node:crypto'
import {
  issueWalletSessionToken,
  isWalletSessionToken,
  stellarSignInUid,
  verifyWalletSessionToken,
  walletSessionConfigured,
} from '../wallet-session'

describe('wallet-session tokens', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv, WALLET_SESSION_SECRET: 'test-secret' }
    delete process.env.WALLET_SESSION_TTL_SECONDS
  })

  afterAll(() => {
    process.env = originalEnv
  })

  const input = {
    uid: 'stellar_abc123',
    walletAddress: 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57',
    tenantId: 'safetrust',
  }

  it('issues and verifies a token round-trip', () => {
    const token = issueWalletSessionToken(input)
    expect(token).toEqual(expect.stringMatching(/^wlt1\./))
    expect(isWalletSessionToken(token!)).toBe(true)

    const claims = verifyWalletSessionToken(token!)
    expect(claims).toEqual({
      uid: input.uid,
      walletAddress: input.walletAddress,
      tenantId: input.tenantId,
      expiresAt: expect.any(Number),
    })
    expect(claims!.expiresAt * 1000).toBeGreaterThan(Date.now())
  })

  it('rejects tampered, malformed, and foreign tokens', () => {
    const token = issueWalletSessionToken(input)!
    expect(verifyWalletSessionToken(`${token}x`)).toBeNull()
    expect(verifyWalletSessionToken('wlt1.not-a-token')).toBeNull()
    expect(verifyWalletSessionToken('wlt1.')).toBeNull()
    expect(verifyWalletSessionToken('firebase-jwt-looking-token')).toBeNull()
    expect(isWalletSessionToken('firebase-jwt-looking-token')).toBe(false)
  })

  it('rejects tokens signed with a different secret', () => {
    const token = issueWalletSessionToken(input)!
    process.env.WALLET_SESSION_SECRET = 'other-secret'
    expect(verifyWalletSessionToken(token)).toBeNull()
  })

  it('rejects expired tokens', () => {
    process.env.WALLET_SESSION_TTL_SECONDS = '1'
    const token = issueWalletSessionToken(input)!
    const [body] = token.slice('wlt1.'.length).split('.')
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    payload.exp = Math.floor(Date.now() / 1000) - 10
    // Re-sign the expired payload with the same secret to isolate expiry.
    const forgedBody = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const sig = createHmac('sha256', 'test-secret').update(`wlt1.${forgedBody}`).digest('base64url')
    expect(verifyWalletSessionToken(`wlt1.${forgedBody}.${sig}`)).toBeNull()
  })

  it('fails closed when no secret is configured', () => {
    delete process.env.WALLET_SESSION_SECRET
    expect(walletSessionConfigured()).toBe(false)
    expect(issueWalletSessionToken(input)).toBeNull()
    expect(verifyWalletSessionToken('wlt1.abc.def')).toBeNull()
  })

  it('derives the documented stellar_<sha256(address)> uid', () => {
    const expected = `stellar_${createHash('sha256').update(input.walletAddress).digest('hex')}`
    expect(stellarSignInUid(input.walletAddress)).toBe(expected)
    expect(stellarSignInUid(input.walletAddress)).toMatch(/^stellar_[0-9a-f]{64}$/)
  })
})
