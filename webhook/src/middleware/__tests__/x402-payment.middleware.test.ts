import express, { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import type { FacilitatorClient } from '@x402/core/server'
import { x402Client } from '@x402/core/client'
import { x402HTTPClient } from '@x402/core/http'
import {
  DEFAULT_TESTNET_FACILITATOR_URL,
  buildX402ResourceServer,
  getX402Config,
  setX402ResourceServer,
} from '../../config/x402'
import {
  getX402Engine,
  requireX402Payment,
  requirementsFor,
  setX402Engine,
} from '../x402-payment.middleware'

jest.mock('../../services/agent-spending-limits.service', () => {
  const actual = jest.requireActual('../../services/agent-spending-limits.service')
  return {
    ...actual,
    getAgentSpendingLimits: jest.fn(),
  }
})

import { getAgentSpendingLimits } from '../../services/agent-spending-limits.service'

const VALID_PLATFORM_WALLET =
  'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57'
const TESTNET_USDC =
  'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const PUBNET_USDC =
  'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'

function createMockFacilitator(network: 'stellar:testnet' | 'stellar:pubnet' = 'stellar:testnet'): FacilitatorClient {
  return {
    getSupported: jest.fn().mockResolvedValue({
      kinds: [
        {
          x402Version: 2,
          scheme: 'exact',
          network,
          extra: { areFeesSponsored: true },
        },
      ],
      signers: {
        'stellar:*': ['GC6CSXBV4C6RL3HEDTW57KXYXSSXKAWKGYDEOSATXM3XNKXSR2VRYN3K'],
      },
      extensions: [],
    }),
    verify: jest.fn().mockResolvedValue({
      isValid: true,
      payer: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
    }),
    settle: jest.fn().mockResolvedValue({
      success: true,
      transaction: 'mock-stellar-settle-tx-hash',
      network,
    }),
  }
}

describe('x402-payment.middleware', () => {
  let req: any
  let res: any
  let next: jest.Mock

  beforeEach(() => {
    req = {
      headers: {},
      protocol: 'https',
      originalUrl: '/api/v1/bookings',
      get: jest.fn((name: string) => (name.toLowerCase() === 'host' ? 'api.safetrust.local' : undefined)),
    }
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
    }
    next = jest.fn()
    delete process.env.STELLAR_NETWORK
    delete process.env.X402_NETWORK
    delete process.env.X402_FACILITATOR_URL
    process.env.SAFETRUST_PLATFORM_WALLET = VALID_PLATFORM_WALLET
    process.env.X402_ENABLED = 'true'
    setX402Engine(undefined as unknown as null)
    setX402ResourceServer(null)
  })

  afterEach(() => {
    jest.clearAllMocks()
    setX402ResourceServer(null)
  })

  it('returns 503 when x402 is disabled', async () => {
    process.env.X402_ENABLED = 'false'
    setX402Engine(null)

    await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Feature Unavailable',
        feature: 'x402',
      })
    )
    expect(next).not.toHaveBeenCalled()
  })

  it('returns 503 when the platform wallet is missing', async () => {
    delete process.env.SAFETRUST_PLATFORM_WALLET

    await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({
      error: 'Feature Unavailable',
      feature: 'x402',
      message: 'x402 platform wallet is not configured',
    })
    expect(next).not.toHaveBeenCalled()
  })

  it('returns 503 when the platform wallet contains only whitespace', async () => {
    process.env.SAFETRUST_PLATFORM_WALLET = '   '

    await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

    expect(res.status).toHaveBeenCalledWith(503)
    expect(res.json).toHaveBeenCalledWith({
      error: 'Feature Unavailable',
      feature: 'x402',
      message: 'x402 platform wallet is not configured',
    })
    expect(next).not.toHaveBeenCalled()
  })

  it('uses a single default facilitator URL on testnet when X402_FACILITATOR_URL is unset', () => {
    const config = getX402Config()
    expect(config.facilitatorUrl).toBe(DEFAULT_TESTNET_FACILITATOR_URL)
  })

  describe('Missing Payment Header (402 Payment Required)', () => {
    it('returns 503 when no engine is loaded', async () => {
      setX402Engine(null)
      const middleware = requireX402Payment(0.10)
      await middleware(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith({
        error: 'Feature Unavailable',
        feature: 'x402',
        message: 'x402 payment processor is unavailable',
      })
      expect(next).not.toHaveBeenCalled()
    })

    it('returns v2-compliant 402 challenge with amount "1000000" for 0.10 USDC and "100000" for 0.01 USDC', async () => {
      await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(402)
      expect(res.set).toHaveBeenCalledWith('PAYMENT-REQUIRED', expect.any(String))

      const headerVal = (res.set as jest.Mock).mock.calls[0][1] as string
      const decoded = JSON.parse(Buffer.from(headerVal, 'base64').toString('utf8'))
      expect(decoded).toMatchObject({
        x402Version: 2,
        error: 'Payment Required',
        resource: {
          url: 'https://api.safetrust.local/api/v1/bookings',
          mimeType: 'application/json',
        },
        accepts: [
          expect.objectContaining({
            scheme: 'exact',
            network: 'stellar:testnet',
            amount: '1000000',
            asset: TESTNET_USDC,
            payTo: VALID_PLATFORM_WALLET,
            maxTimeoutSeconds: 300,
            extra: expect.objectContaining({ areFeesSponsored: true }),
          }),
        ],
      })
      expect(res.json).toHaveBeenCalledWith(decoded)

      // Hold fee: 0.01 USDC -> "100000" base units
      res.status.mockClear()
      res.json.mockClear()
      res.set.mockClear()
      await requireX402Payment(0.01)(req as Request, res as Response, next as NextFunction)
      const holdDecoded = JSON.parse(
        Buffer.from((res.set as jest.Mock).mock.calls[0][1] as string, 'base64').toString('utf8')
      )
      expect(holdDecoded.accepts[0].amount).toBe('100000')
    })

    it('returns v2 mainnet challenge when STELLAR_NETWORK=mainnet', async () => {
      process.env.STELLAR_NETWORK = 'mainnet'
      process.env.X402_FACILITATOR_URL = 'https://facilitator.safetrust.example'
      const server = buildX402ResourceServer(createMockFacilitator('stellar:pubnet'), 'stellar:pubnet')
      await server.initialize()
      setX402ResourceServer(server)

      await requireX402Payment(0.25)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(402)
      const decoded = JSON.parse(
        Buffer.from((res.set as jest.Mock).mock.calls[0][1] as string, 'base64').toString('utf8')
      )
      expect(decoded.accepts[0]).toMatchObject({
        scheme: 'exact',
        network: 'stellar:pubnet',
        amount: '2500000',
        asset: PUBNET_USDC,
        payTo: VALID_PLATFORM_WALLET,
        maxTimeoutSeconds: 300,
      })
    })
  })

  describe('Invalid Payment Header (402 with fresh PAYMENT-REQUIRED header)', () => {
    it('returns 402 with invalid_reason and PAYMENT-REQUIRED header when verification fails', async () => {
      setX402Engine({
        validateX402Payment: jest.fn().mockReturnValue(
          JSON.stringify({
            is_valid: false,
            payer_address: null,
            amount_usdc: 0,
            network: '',
            invalid_reason: 'Invalid X-Payment header',
          })
        ),
      })

      req.headers['x-payment'] = 'invalid-header-format'
      await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(402)
      expect(res.set).toHaveBeenCalledWith('PAYMENT-REQUIRED', expect.any(String))
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Invalid x402 payment',
          invalid_reason: 'Invalid X-Payment header',
          x402Version: 2,
          accepts: [
            expect.objectContaining({
              amount: '1000000',
              asset: TESTNET_USDC,
              payTo: VALID_PLATFORM_WALLET,
            }),
          ],
        })
      )
      expect(next).not.toHaveBeenCalled()
    })
  })

  describe('Valid Payment Header (Success Flow)', () => {
    it('populates req.x402 and calls next() on valid payment', async () => {
      setX402Engine({
        validateX402Payment: jest.fn().mockReturnValue(
          JSON.stringify({
            is_valid: true,
            payer_address: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
            amount_usdc: 0.10,
            network: 'stellar:testnet',
            invalid_reason: null,
          })
        ),
      })

      req.headers['x-payment'] = 'x402 valid-b64-payload'
      await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

      expect(next).toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
      expect(req.x402).toEqual({
        payer: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
        amountUsdc: 0.10,
        network: 'stellar:testnet',
        paymentHeader: 'x402 valid-b64-payload',
      })
    })
  })

  describe('Real x402 v2 client <-> real x402ResourceServer round-trip', () => {
    it('matches echoed accepted object via findMatchingRequirements and completes hold (0.01) & booking (0.10) payments', async () => {
      const facilitator = createMockFacilitator('stellar:testnet')
      const resourceServer = buildX402ResourceServer(facilitator, 'stellar:testnet')
      await resourceServer.initialize()
      setX402ResourceServer(resourceServer)
      // Use the real default engine (no fake engine injected)
      const engine = getX402Engine()
      expect(engine).not.toBeNull()

      const app = express()
      app.use(express.json())
      app.post('/api/v1/bookings/hold', requireX402Payment(0.01), (r, s) => {
        s.status(201).json({ paid: true, amountUsdc: r.x402?.amountUsdc })
      })
      app.post('/api/v1/bookings', requireX402Payment(0.10), (r, s) => {
        s.status(201).json({ paid: true, amountUsdc: r.x402?.amountUsdc })
      })

      const client = new x402Client()
      client.setSpendControls(false)
      client.register('stellar:testnet', {
        scheme: 'exact',
        createPaymentPayload: async (x402Version) => ({
          x402Version,
          payload: { transaction: 'mock-signed-soroban-xdr' },
        }),
      })
      const httpClient = new x402HTTPClient(client)

      for (const [path, expectedAmount, expectedUsdc] of [
        ['/api/v1/bookings/hold', '100000', 0.01],
        ['/api/v1/bookings', '1000000', 0.10],
      ] as const) {
        const unpaid = await request(app).post(path).send({})
        expect(unpaid.status).toBe(402)
        expect(unpaid.headers['payment-required']).toBeDefined()

        const paymentRequired = httpClient.getPaymentRequiredResponse(
          (name) => unpaid.headers[name.toLowerCase()] as string | undefined,
          unpaid.body
        )
        expect(paymentRequired.accepts[0].amount).toBe(expectedAmount)

        const paymentPayload = await httpClient.createPaymentPayload(paymentRequired)

        // Prove echoed accepted passes findMatchingRequirements directly
        const serverReqs = await requirementsFor(expectedUsdc)
        expect(resourceServer.findMatchingRequirements(serverReqs, paymentPayload)).not.toBeNull()

        const headers = httpClient.encodePaymentSignatureHeader(paymentPayload)
        const paid = await request(app).post(path).set(headers).send({})
        expect(paid.status).toBe(201)
        expect(paid.body).toEqual({ paid: true, amountUsdc: expectedUsdc })
      }
    })

    it('rejects tampered amount, asset, payTo, or network in accepted with 402 + fresh PAYMENT-REQUIRED header', async () => {
      const facilitator = createMockFacilitator('stellar:testnet')
      const resourceServer = buildX402ResourceServer(facilitator, 'stellar:testnet')
      await resourceServer.initialize()
      setX402ResourceServer(resourceServer)

      const app = express()
      app.use(express.json())
      app.post('/api/v1/bookings', requireX402Payment(0.10), (_r, s) => {
        s.status(201).json({ paid: true })
      })

      const unpaid = await request(app).post('/api/v1/bookings').send({})
      const challenge = JSON.parse(
        Buffer.from(unpaid.headers['payment-required'], 'base64').toString('utf8')
      )
      const validAccepted = challenge.accepts[0]

      const tamperedCases = [
        { ...validAccepted, amount: '50000' },
        { ...validAccepted, asset: PUBNET_USDC },
        { ...validAccepted, payTo: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ' },
        { ...validAccepted, network: 'stellar:pubnet' },
      ]

      for (const tampered of tamperedCases) {
        const encoded = Buffer.from(
          JSON.stringify({
            x402Version: 2,
            accepted: tampered,
            payload: { transaction: 'mock-signed-soroban-xdr' },
          })
        ).toString('base64')

        const rejected = await request(app)
          .post('/api/v1/bookings')
          .set('PAYMENT-SIGNATURE', encoded)
          .send({})

        expect(rejected.status).toBe(402)
        expect(rejected.headers['payment-required']).toBeDefined()
        expect(facilitator.verify).not.toHaveBeenCalled()
      }
    })
  })

  describe('Error Handling', () => {
    it('returns 500 when an unexpected exception occurs during validation', async () => {
      setX402Engine({
        validateX402Payment: jest.fn().mockImplementation(() => {
          throw new Error('Fatal native exception')
        }),
      })

      req.headers['x-payment'] = 'x402 valid-payload'
      await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(500)
      expect(res.json).toHaveBeenCalledWith({
        error: 'Payment validation failed',
      })
      expect(next).not.toHaveBeenCalled()
    })
  })

  describe('Agent spending limit enforcement (#944)', () => {
    beforeEach(() => {
      ;(getAgentSpendingLimits as jest.Mock).mockResolvedValue({
        max_per_call: '0.1000000',
        session_budget: '0.1500000',
        max_deposit: '200.0000000',
        currency: 'USDC',
        updated_at: null,
      })
    })

    it('refuses a paid agent call above max_per_call before advertising a 402 challenge', async () => {
      ;(getAgentSpendingLimits as jest.Mock).mockResolvedValue({
        max_per_call: '0.0050000',
        session_budget: '0.1500000',
        max_deposit: '200.0000000',
        currency: 'USDC',
        updated_at: null,
      })
      req.context = {
        uid: 'agent-user',
        tenantId: 'safetrust',
        roles: ['guest'],
        actor: 'agent',
      }

      await requireX402Payment(0.01)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith({
        error: 'limit_exceeded',
        limit: 'max_per_call',
      })
      // Refused before the 402 challenge was advertised to the agent.
      expect(res.set).not.toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
    })

    it('lets an agent call through to the 402 challenge when within max_per_call', async () => {
      req.context = {
        uid: 'agent-user',
        tenantId: 'safetrust',
        roles: ['guest'],
        actor: 'agent',
      }

      await requireX402Payment(0.01)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(402)
      expect(res.set).toHaveBeenCalledWith('PAYMENT-REQUIRED', expect.any(String))
    })

    it('never limits a user session, even above any stored limit', async () => {
      req.context = {
        uid: 'guest-user',
        tenantId: 'safetrust',
        roles: ['guest'],
        actor: 'user',
      }

      await requireX402Payment(0.10)(req as Request, res as Response, next as NextFunction)

      expect(res.status).toHaveBeenCalledWith(402)
      expect(getAgentSpendingLimits).not.toHaveBeenCalled()
    })
  })

  describe('price precision', () => {
    afterEach(() => setX402ResourceServer(null))

    it.each([
      [0.0000001, '1'],
      [0.001, '10000'],
      [0.005, '50000'],
      [0.01, '100000'],
      [0.10, '1000000'],
    ])('requests exactly %p USDC', async (price, amount) => {
      setX402ResourceServer(
        buildX402ResourceServer(createMockFacilitator('stellar:testnet'), 'stellar:testnet')
      )
      const [requirements] = await requirementsFor(price)
      expect(requirements.amount).toBe(amount)
    })

    it.each([0, -0.01, 0.00000001, NaN])('refuses to register a route priced %p', (price) => {
      expect(() => requireX402Payment(price)).toThrow(RangeError)
    })
  })
})
