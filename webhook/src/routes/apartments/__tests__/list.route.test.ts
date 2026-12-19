jest.mock('../../../middleware/auth.middleware', () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: (error?: Error) => void) => next(),
}))

import express from 'express'
import request from 'supertest'
import apartmentRoutes from '../list.route'

describe('apartment data x402 gate', () => {
  const previousEnabled = process.env.X402_ENABLED
  const previousNetwork = process.env.STELLAR_NETWORK
  const previousWallet = process.env.SAFETRUST_PLATFORM_WALLET

  afterAll(() => {
    if (previousEnabled === undefined) delete process.env.X402_ENABLED
    else process.env.X402_ENABLED = previousEnabled
    if (previousNetwork === undefined) delete process.env.STELLAR_NETWORK
    else process.env.STELLAR_NETWORK = previousNetwork
    if (previousWallet === undefined) delete process.env.SAFETRUST_PLATFORM_WALLET
    else process.env.SAFETRUST_PLATFORM_WALLET = previousWallet
  })

  it('offers the apartment listing for 0.005 USDC when x402 is enabled', async () => {
    process.env.X402_ENABLED = 'true'
    process.env.STELLAR_NETWORK = 'testnet'
    process.env.SAFETRUST_PLATFORM_WALLET = ''

    const app = express()
    app.use(apartmentRoutes)
    const response = await request(app)
      .get('/')
      .set('x-payment-protocol', 'x402')

    expect(response.status).toBe(402)
    expect(response.body.accepts[0].max_amount_usdc).toBe(0.005)
  })
})
