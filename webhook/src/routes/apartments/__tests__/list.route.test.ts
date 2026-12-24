jest.mock('../../../middleware/auth.middleware', () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: (error?: Error) => void) => next(),
  optionalAuthMiddleware: (_req: unknown, _res: unknown, next: (error?: Error) => void) => next(),
}))

jest.mock('../list.handler', () => ({
  listApartments: jest.fn((_req: unknown, res: { json: (body: unknown) => void }) => res.json([])),
  getApartmentById: jest.fn((_req: unknown, res: { json: (body: unknown) => void }) => res.json({})),
  createApartment: jest.fn(),
}))

import express from 'express'
import request from 'supertest'
import type { Response } from 'express'
import {
  setPropertyPaymentMiddleware,
} from '../../../middleware/x402-unless-authenticated'
import { APARTMENT_LIST_ROUTE } from '../../../config/x402-discovery'
import { setX402ResourceServer } from '../../../config/x402'
import { getApartmentById, listApartments } from '../list.handler'
import apartmentRoutes from '../index'

const APARTMENT_ID = '11111111-1111-4111-8111-111111111111'

describe('apartment data x402 gate', () => {
  const previousEnabled = process.env.X402_ENABLED
  const previousNetwork = process.env.STELLAR_NETWORK
  const previousWallet = process.env.SAFETRUST_PLATFORM_WALLET

  afterAll(() => {
    setPropertyPaymentMiddleware(null, APARTMENT_LIST_ROUTE)
    if (previousEnabled === undefined) delete process.env.X402_ENABLED
    else process.env.X402_ENABLED = previousEnabled
    if (previousNetwork === undefined) delete process.env.STELLAR_NETWORK
    else process.env.STELLAR_NETWORK = previousNetwork
    if (previousWallet === undefined) delete process.env.SAFETRUST_PLATFORM_WALLET
    else process.env.SAFETRUST_PLATFORM_WALLET = previousWallet
  })

  it('passes validated listing reads to x402 when enabled', async () => {
    process.env.X402_ENABLED = 'true'
    const paymentMiddleware = jest.fn((_req: unknown, res: Response) =>
      res.status(402).json({ error: 'Payment Required' })
    )
    setPropertyPaymentMiddleware(paymentMiddleware, APARTMENT_LIST_ROUTE)

    const app = express()
    app.use('/api/apartments', apartmentRoutes)
    const response = await request(app)
      .get('/api/apartments')

    expect(response.status).toBe(402)
    expect(paymentMiddleware).toHaveBeenCalledTimes(1)
  })

  it('validates listing filters before reaching x402 payment handling', async () => {
    process.env.X402_ENABLED = 'true'
    const paymentMiddleware = jest.fn((_req: unknown, res: Response) =>
      res.status(402).json({ error: 'Payment Required' })
    )
    setPropertyPaymentMiddleware(paymentMiddleware, APARTMENT_LIST_ROUTE)

    const app = express()
    app.use('/api/apartments', apartmentRoutes)
    const response = await request(app)
      .get('/api/apartments?minPrice=bad')

    expect(response.status).toBe(400)
    expect(paymentMiddleware).not.toHaveBeenCalled()
  })

  it.each([
    ['list', '/api/apartments?page=1', '/api/apartments?page=1'],
    ['list with trailing slash', '/api/apartments/', '/api/apartments/'],
    ['detail', `/api/apartments/${APARTMENT_ID}`, `/api/apartments/${APARTMENT_ID}`],
  ])('charges anonymous %s reads through the real x402 middleware', async (_case, path, resourcePath) => {
    setPropertyPaymentMiddleware(null, APARTMENT_LIST_ROUTE)
    setX402ResourceServer(null)
    process.env.X402_ENABLED = 'true'
    process.env.STELLAR_NETWORK = 'testnet'
    process.env.SAFETRUST_PLATFORM_WALLET =
      'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57'

    const app = express()
    app.use('/api/apartments', apartmentRoutes)
    const response = await request(app).get(path)

    expect(response.status).toBe(402)
    const challenge = JSON.parse(
      Buffer.from(response.headers['payment-required'], 'base64').toString('utf8')
    )
    expect(challenge.resource.url.endsWith(resourcePath)).toBe(true)
    expect(challenge.resource.description).toBe('SafeTrust API access')
    expect(challenge.accepts[0].amount).toBe('50000')
    expect(challenge.extensions?.bazaar).toBeUndefined()
    expect(listApartments).not.toHaveBeenCalled()
    expect(getApartmentById).not.toHaveBeenCalled()
  })
})
