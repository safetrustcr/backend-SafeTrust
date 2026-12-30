import { createHash } from 'node:crypto'
import { Keypair } from '@stellar/stellar-sdk'
import express from 'express'
import request from 'supertest'
import { errorHandler } from '../../../middleware/error-handler'
import { requestId } from '../../../middleware/logger'
import type { WalletSessionChallengeRow } from '../../../repositories/wallet-session.repository'

process.env.WALLET_SESSION_RATE_LIMIT_MAX = '1000'

/** In-memory stand-in for the tables; signatures and messages are real. */
const mockDb = {
  challenges: new Map<string, WalletSessionChallengeRow>(),
  users: new Map<string, string[]>(),
  wallets: new Map<string, string>(),
  personClaims: new Set<string>(),
}
const mockCreateCustomToken = jest.fn()
const mockGetApp = jest.fn()

jest.mock('firebase-admin/app', () => ({ getApp: () => mockGetApp() }))
jest.mock('firebase-admin/auth', () => ({
  getAuth: () => ({ createCustomToken: (...args: unknown[]) => mockCreateCustomToken(...args) }),
}))
jest.mock('../../../db/pool', () => ({
  withTransaction: (fn: (client: unknown) => unknown) => fn({}),
}))
jest.mock('../../../repositories/user.repository', () => ({
  findUserByUid: async (uid: string) => (mockDb.users.has(uid) ? { id: uid } : null),
  listUserRoles: async (uid: string) => mockDb.users.get(uid) ?? [],
}))
jest.mock('../../../repositories/wallet.repository', () => ({
  findWalletOwner: async (_client: unknown, address: string) =>
    mockDb.wallets.has(address) ? { user_id: mockDb.wallets.get(address) } : null,
  insertVerifiedWallet: async (_client: unknown, uid: string, address: string) => {
    mockDb.wallets.set(address, uid)
  },
}))
jest.mock('../../../repositories/wallet-session.repository', () => ({
  createWalletSessionChallenge: async (input: Record<string, string>) => {
    mockDb.challenges.set(input.challengeId, {
      wallet_address: input.address,
      tenant_id: input.tenantId,
      domain: input.domain,
      network: input.network,
      nonce: input.nonce,
      expires_at: new Date(input.expiresAt),
    })
  },
  findWalletSessionChallenge: async (_client: unknown, id: string) => mockDb.challenges.get(id) ?? null,
  deleteWalletSessionChallenge: async (_client: unknown, id: string) => { mockDb.challenges.delete(id) },
  lockWalletSignIn: async () => undefined,
  isWalletClaimedByPerson: async (_client: unknown, address: string) => mockDb.personClaims.has(address),
  createWalletSessionUser: async (_client: unknown, uid: string) => { mockDb.users.set(uid, ['guest']) },
  touchWalletSessionUser: async () => undefined,
}))

import walletSessionRoutes from '../wallet-session'

const app = express()
app.use(requestId)
app.use(express.json())
app.use('/api/auth/wallet-session', walletSessionRoutes)
app.use(errorHandler)

const CUSTOM_TOKEN = 'custom-token-secret'
const ENV = {
  WALLET_CHALLENGE_DOMAIN: 'api.safetrust.example',
  STELLAR_NETWORK: 'testnet',
  FIREBASE_WEB_API_KEY: 'web-api-key',
}
const originalEnv = { ...process.env }
const originalFetch = global.fetch

let wallet: Keypair
let signers: Array<{ key: string; weight: number }>
let logs: string[]

const agentUid = (address: string) => `agent_${createHash('sha256').update(address).digest('hex')}`
const sign = (message: string, key = wallet) =>
  Buffer.from(key.sign(Buffer.from(message, 'utf8'))).toString('hex')
const challengeFor = (address: string) =>
  request(app).post('/api/auth/wallet-session/challenge').send({ wallet_address: address })
const verify = (challengeId: string, signature: string) =>
  request(app).post('/api/auth/wallet-session/verify').send({ challengeId, signature })

async function newChallenge(): Promise<{ challengeId: string; challenge: string }> {
  const response = await challengeFor(wallet.publicKey())
  expect(response.status).toBe(200)
  return response.body
}

beforeEach(() => {
  Object.assign(process.env, ENV)
  mockDb.challenges.clear()
  mockDb.users.clear()
  mockDb.wallets.clear()
  mockDb.personClaims.clear()
  mockGetApp.mockReset()
  mockCreateCustomToken.mockReset().mockResolvedValue(CUSTOM_TOKEN)
  wallet = Keypair.random()
  signers = [{ key: wallet.publicKey(), weight: 1 }]
  global.fetch = jest.fn(async () => new Response(JSON.stringify({
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    signers,
  }))) as typeof fetch
  logs = []
  for (const method of ['log', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, method).mockImplementation((line) => { logs.push(String(line)) })
  }
})

afterEach(() => jest.restoreAllMocks())

afterAll(() => {
  process.env = originalEnv
  global.fetch = originalFetch
})

describe('wallet sign-in', () => {
  it('signs a new wallet in without any session and creates a guest account', async () => {
    const { challengeId, challenge } = await newChallenge()
    expect(JSON.parse(challenge)).toMatchObject({
      purpose: 'SafeTrust agent sign-in',
      walletAddress: wallet.publicKey(),
      tenant: 'safetrust',
      domain: 'api.safetrust.example',
      network: 'testnet',
    })

    const response = await verify(challengeId, sign(challenge))

    const uid = agentUid(wallet.publicKey())
    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body).toEqual({
      customToken: CUSTOM_TOKEN,
      firebaseApiKey: 'web-api-key',
      uid,
      wallet_address: wallet.publicKey(),
    })
    expect(mockCreateCustomToken).toHaveBeenCalledWith(uid, { actor: 'agent', wallet: wallet.publicKey() })
    expect(mockDb.users.get(uid)).toEqual(['guest'])
    expect(mockDb.wallets.get(wallet.publicKey())).toBe(uid)
  })

  it('returns to the same account on the next sign-in', async () => {
    const first = await newChallenge()
    const second = await newChallenge()
    const a = await verify(first.challengeId, sign(first.challenge))
    const b = await verify(second.challengeId, sign(second.challenge))
    expect(b.status).toBe(200)
    expect(b.body.uid).toBe(a.body.uid)
    expect(mockDb.users.size).toBe(1)
  })

  it('rejects a reused challenge', async () => {
    const { challengeId, challenge } = await newChallenge()
    expect((await verify(challengeId, sign(challenge))).status).toBe(200)

    const replay = await verify(challengeId, sign(challenge))
    expect(replay.status).toBe(409)
    expect(replay.body.code).toBe('wallet_challenge_already_used_or_unknown')
  })

  it('rejects an expired challenge', async () => {
    const { challengeId, challenge } = await newChallenge()
    mockDb.challenges.get(challengeId)!.expires_at = new Date(Date.now() - 1)

    const response = await verify(challengeId, sign(challenge))
    expect(response.status).toBe(401)
    expect(response.body.code).toBe('wallet_challenge_expired')
  })

  it.each([
    ['domain', { WALLET_CHALLENGE_DOMAIN: 'other.example' }],
    ['network', { STELLAR_NETWORK: 'mainnet' }],
  ])('rejects a challenge issued for another %s', async (_name, env) => {
    const { challengeId, challenge } = await newChallenge()
    Object.assign(process.env, env)

    const response = await verify(challengeId, sign(challenge))
    expect(response.status).toBe(401)
    expect(response.body.code).toBe('wallet_challenge_context_mismatch')
  })

  it.each([
    ['the wallet-linking purpose', { purpose: 'SafeTrust wallet ownership verification' }],
    ['the agent-link purpose', { purpose: 'agent-link' }],
    ['another domain', { domain: 'evil.example' }],
    ['another network', { network: 'mainnet' }],
    ['another tenant', { tenant: 'hotel_industry' }],
  ])('rejects a signature over a message with %s', async (_name, change) => {
    const { challengeId, challenge } = await newChallenge()
    const altered = JSON.stringify({ ...JSON.parse(challenge), ...change })

    const response = await verify(challengeId, sign(altered))
    expect(response.status).toBe(401)
    expect(response.body.code).toBe('invalid_wallet_signature')
    expect(mockCreateCustomToken).not.toHaveBeenCalled()
  })

  it('rejects a signature made by another key', async () => {
    const { challengeId, challenge } = await newChallenge()
    const response = await verify(challengeId, sign(challenge, Keypair.random()))
    expect(response.body.code).toBe('invalid_wallet_signature')
  })

  it.each([
    ['is registered to another account', () => mockDb.wallets.set(wallet.publicKey(), 'human-1')],
    ['is claimed by a person', () => mockDb.personClaims.add(wallet.publicKey())],
  ])('refuses a wallet that %s', async (_name, claim) => {
    const { challengeId, challenge } = await newChallenge()
    claim()

    const response = await verify(challengeId, sign(challenge))
    expect(response.status).toBe(409)
    expect(response.body.code).toBe('wallet_belongs_to_account')
    expect(mockCreateCustomToken).not.toHaveBeenCalled()
    expect(mockDb.users.size).toBe(0)
  })

  it.each([[['guest', 'host']], [['admin']], [[]]])('refuses an account with roles %j', async (roles) => {
    const { challengeId, challenge } = await newChallenge()
    mockDb.users.set(agentUid(wallet.publicKey()), roles)

    const response = await verify(challengeId, sign(challenge))
    expect(response.status).toBe(403)
    expect(mockCreateCustomToken).not.toHaveBeenCalled()
  })

  it('refuses a multi-signer account and a malformed address', async () => {
    signers.push({ key: Keypair.random().publicKey(), weight: 1 })
    expect((await challengeFor(wallet.publicKey())).body.code).toBe('unsupported_stellar_account_type')
    expect((await challengeFor('GABC')).body.code).toBe('invalid_stellar_account')
    expect(mockDb.challenges.size).toBe(0)
  })

  it('answers 503 when Firebase sign-in is not configured', async () => {
    delete process.env.FIREBASE_WEB_API_KEY
    expect((await challengeFor(wallet.publicKey())).status).toBe(503)

    process.env.FIREBASE_WEB_API_KEY = 'web-api-key'
    mockGetApp.mockImplementation(() => { throw new Error('no default app') })
    expect((await challengeFor(wallet.publicKey())).body.code).toBe('wallet_session_not_configured')
  })

  it('never logs signatures or tokens', async () => {
    const { challengeId, challenge } = await newChallenge()
    const wrong = sign(challenge, Keypair.random())
    const right = sign(challenge)
    await verify(challengeId, wrong)
    await verify(challengeId, right)
    await verify(challengeId, right)

    const output = logs.join('\n')
    expect(output).toContain('auth.wallet_session.signed_in')
    for (const secret of [wrong, right, CUSTOM_TOKEN]) expect(output).not.toContain(secret)
  })
})

describe('wallet sign-in rate limit', () => {
  it('shares a limit of 10 requests between challenge and verify', async () => {
    delete process.env.WALLET_SESSION_RATE_LIMIT_MAX
    let router!: express.Router
    jest.isolateModules(() => { router = require('../wallet-session').default })
    const limited = express().use(express.json()).use(router)

    for (let i = 0; i < 10; i += 1) {
      expect((await request(limited).post('/challenge').send({})).status).toBe(400)
    }
    expect((await request(limited).post('/verify').send({})).status).toBe(429)
  })
})
