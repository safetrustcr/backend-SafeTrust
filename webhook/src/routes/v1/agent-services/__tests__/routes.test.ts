import express from 'express'
import request from 'supertest'
import { setX402ResourceServer } from '../../../../config/x402'
import { errorHandler } from '../../../../middleware/error-handler'
import {
  findPropertyAvailability,
  findPropertyExists,
  findPropertyVerification,
} from '../../../../repositories/property.repository'
import agentServicesRouter, { setAgentServicePaymentMiddleware } from '../index'

jest.mock('../../../../repositories/property.repository', () => ({
  findPropertyExists: jest.fn(),
  findPropertyVerification: jest.fn(),
  findPropertyAvailability: jest.fn(),
}))

jest.mock('../../../../middleware/auth.middleware', () => ({
  optionalAuthMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}))

const mockGetAgentSpendingLimits = jest.fn()
jest.mock('../../../../services/agent-spending-limits.service', () => ({
  getAgentSpendingLimits: (...args: unknown[]) => mockGetAgentSpendingLimits(...args),
  exceedsUsdcLimit: (amount: number | string, limit: string) => Number(amount) > Number(limit),
}))

const PROPERTY_ID = '11111111-1111-4111-8111-111111111111'
const QUERY = 'check_in=2099-12-15&check_out=2099-12-20&guests=2'
const AGENT_CONTEXT = {
  uid: 'agent-user',
  tenantId: 'safetrust',
  roles: ['guest'],
  actor: 'agent' as const,
}
const USER_CONTEXT = {
  uid: 'guest-user',
  tenantId: 'safetrust',
  roles: ['guest'],
  actor: 'user' as const,
}

const originalEnv = {
  enabled: process.env.X402_ENABLED,
  network: process.env.STELLAR_NETWORK,
  payTo: process.env.SAFETRUST_PLATFORM_WALLET,
}

function createApp(context?: Record<string, unknown> | null) {
  const app = express()
  app.use((req, _res, next) => {
    if (context) (req as any).context = context
    next()
  })
  app.use('/api/v1/agent-services', agentServicesRouter)
  app.use(errorHandler)
  return app
}

describe('agent-services routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env.X402_ENABLED = 'true'
    process.env.STELLAR_NETWORK = 'testnet'
    process.env.SAFETRUST_PLATFORM_WALLET =
      'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ'
    ;(findPropertyExists as jest.Mock).mockResolvedValue(true)
    mockGetAgentSpendingLimits.mockResolvedValue({
      max_per_call: '0.1000000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      currency: 'USDC',
      updated_at: null,
    })
  })

  afterEach(() => {
    setAgentServicePaymentMiddleware(null)
    setX402ResourceServer(null)
    if (originalEnv.enabled === undefined) delete process.env.X402_ENABLED
    else process.env.X402_ENABLED = originalEnv.enabled
    if (originalEnv.network === undefined) delete process.env.STELLAR_NETWORK
    else process.env.STELLAR_NETWORK = originalEnv.network
    if (originalEnv.payTo === undefined) delete process.env.SAFETRUST_PLATFORM_WALLET
    else process.env.SAFETRUST_PLATFORM_WALLET = originalEnv.payTo
  })

  it.each([
    ['invalid verification id', '/api/v1/agent-services/properties/not-a-uuid/verification'],
    ['invalid booking-conditions id', `/api/v1/agent-services/properties/not-a-uuid/booking-conditions?${QUERY}`],
    ['reversed booking-conditions dates', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?check_in=2099-12-20&check_out=2099-12-15&guests=2`],
    ['non-positive guests', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?check_in=2099-12-15&check_out=2099-12-20&guests=0`],
  ])('returns 400 for %s without asking for payment', async (_label, path) => {
    const res = await request(createApp()).get(path)

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(findPropertyExists).not.toHaveBeenCalled()
  })

  it.each([
    ['verification', `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`],
    ['booking-conditions', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`],
  ])('returns 503 for %s when X402_ENABLED is not true', async (_label, path) => {
    process.env.X402_ENABLED = 'false'

    const res = await request(createApp()).get(path)

    expect(res.status).toBe(503)
    expect(res.body.feature).toBe('x402')
  })

  it.each([
    ['verification', `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`],
    ['booking-conditions', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`],
  ])('returns 404 for unknown property on %s without asking for payment', async (_label, path) => {
    ;(findPropertyExists as jest.Mock).mockResolvedValueOnce(false)

    const res = await request(createApp()).get(path)

    expect(res.status).toBe(404)
    expect(findPropertyVerification).not.toHaveBeenCalled()
    expect(findPropertyAvailability).not.toHaveBeenCalled()
  })

  it.each([
    ['verification', `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`],
    ['booking-conditions', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`],
  ])('returns 402 with amount "50000" for unpaid %s call', async (_label, path) => {
    const res = await request(createApp()).get(path)

    expect(res.status).toBe(402)
    expect(res.headers['payment-required']).toBeDefined()
    const challenge = JSON.parse(
      Buffer.from(res.headers['payment-required'], 'base64').toString('utf8')
    )
    expect(challenge.x402Version).toBe(2)
    expect(challenge.accepts[0].amount).toBe('50000')
    expect(findPropertyVerification).not.toHaveBeenCalled()
    expect(findPropertyAvailability).not.toHaveBeenCalled()
  })

  it.each([
    ['verification', `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`],
    ['booking-conditions', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`],
  ])('refuses an agent call above max_per_call on %s with 403 before the challenge', async (_label, path) => {
    mockGetAgentSpendingLimits.mockResolvedValue({
      max_per_call: '0.0010000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      currency: 'USDC',
      updated_at: null,
    })

    const res = await request(createApp(AGENT_CONTEXT)).get(path)

    expect(res.status).toBe(403)
    expect(res.body).toEqual({ error: 'limit_exceeded', limit: 'max_per_call' })
    expect(res.headers['payment-required']).toBeUndefined()
    expect(findPropertyVerification).not.toHaveBeenCalled()
    expect(findPropertyAvailability).not.toHaveBeenCalled()
  })

  it.each([
    ['verification', `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`],
    ['booking-conditions', `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`],
  ])('lets an agent call within max_per_call reach the 402 challenge on %s', async (_label, path) => {
    const res = await request(createApp(AGENT_CONTEXT)).get(path)

    expect(res.status).toBe(402)
    expect(res.headers['payment-required']).toBeDefined()
    expect(mockGetAgentSpendingLimits).toHaveBeenCalledWith('agent-user')
  })

  it('keeps user sessions exempt from the agent per-call limit', async () => {
    mockGetAgentSpendingLimits.mockResolvedValue({
      max_per_call: '0.0010000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      currency: 'USDC',
      updated_at: null,
    })

    const res = await request(createApp(USER_CONTEXT)).get(
      `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`
    )

    expect(res.status).toBe(402)
    expect(mockGetAgentSpendingLimits).not.toHaveBeenCalled()
  })

  it('returns verification payload when paid', async () => {
    setAgentServicePaymentMiddleware((_req, _res, next) => next())
    ;(findPropertyVerification as jest.Mock).mockResolvedValueOnce({
      id: PROPERTY_ID,
      listing_active: true,
      host_has_verified_wallet: true,
      open_reports_count: 0,
      max_guests: 4,
      bedrooms: 2,
      updated_at: '2026-12-01T10:00:00.000Z',
    })

    const res = await request(createApp()).get(
      `/api/v1/agent-services/properties/${PROPERTY_ID}/verification`
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      property_id: PROPERTY_ID,
      listing_active: true,
      host_has_verified_wallet: true,
      open_reports_count: 0,
      capacity: 4,
      bedrooms: 2,
      last_updated_at: '2026-12-01T10:00:00.000Z',
      verification_scope: 'database_records_only',
    })
    expect(typeof res.body.checked_at).toBe('string')
  })

  it('returns booking-conditions payload when paid', async () => {
    setAgentServicePaymentMiddleware((_req, _res, next) => next())
    ;(findPropertyAvailability as jest.Mock).mockResolvedValueOnce({
      id: PROPERTY_ID,
      name: 'Bay View',
      description: 'Quiet apartment',
      address: { city: 'San Juan' },
      nightly_price: '30.00',
      warranty_deposit: '45.00',
      bedrooms: 2,
      max_guests: 4,
      available: true,
    })

    const res = await request(createApp()).get(
      `/api/v1/agent-services/properties/${PROPERTY_ID}/booking-conditions?${QUERY}`
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      property_id: PROPERTY_ID,
      available: true,
      nights: 5,
      nightly_price: '30.00',
      total: '150.00',
      deposit: '45.00',
      remaining_balance: '150.00',
      asset: 'USDC',
      fees: {
        hold_fee: '0.01',
        booking_fee: '0.10',
        asset: 'USDC',
        refundable: false,
      },
      hold_duration_seconds: 600,
    })
    expect(typeof res.body.unfunded_deposit_policy).toBe('string')
    expect(typeof res.body.checked_at).toBe('string')
  })
})
