jest.mock('../../../middleware/auth.middleware', () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: (error?: Error) => void) => next(),
  optionalAuthMiddleware: (_req: unknown, _res: unknown, next: (error?: Error) => void) => next(),
}))

import express from 'express'
import request from 'supertest'
import type { Response } from 'express'
import {
  setPropertyPaymentMiddleware,
} from '../../../middleware/x402-unless-authenticated'
import apartmentRoutes from '../index'

describe('apartment data x402 gate', () => {
  const previousEnabled = process.env.X402_ENABLED
  const previousNetwork = process.env.STELLAR_NETWORK
  const previousWallet = process.env.SAFETRUST_PLATFORM_WALLET

  afterAll(() => {
    setPropertyPaymentMiddleware(null, 'GET /')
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
    setPropertyPaymentMiddleware(paymentMiddleware, 'GET /')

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
    setPropertyPaymentMiddleware(paymentMiddleware, 'GET /')

    const app = express()
    app.use('/api/apartments', apartmentRoutes)
    const response = await request(app)
      .get('/api/apartments?minPrice=bad')

    expect(response.status).toBe(400)
    expect(paymentMiddleware).not.toHaveBeenCalled()
  })
})
