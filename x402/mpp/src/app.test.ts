import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { USDC_SAC_TESTNET } from '@stellar/mpp'
import { Mppx, stellar, Store } from '@stellar/mpp/charge/server'
import { Challenge } from 'mppx'
import { createApp, type ChargeRequest } from './app.js'
import type { MppConfig } from './config.js'

const config: MppConfig = {
  enabled: true,
  internalSecret: 'internal-secret-with-at-least-thirty-two-chars',
  webhookUrl: 'http://webhook:3000',
  stellarNetwork: 'testnet',
  port: 3001,
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('MPP paid apartment services', () => {
  it('advertises a 50000-base-unit USDC charge in the payment challenge', async () => {
    const mppx = Mppx.create({
      secretKey: 'mpp-server-test-secret-at-least-thirty-two-chars',
      methods: [
        stellar.charge({
          recipient: 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57',
          currency: USDC_SAC_TESTNET,
          network: 'stellar:testnet',
          store: Store.memory(),
        }),
      ],
    })
    const charge: ChargeRequest = (webRequest) =>
      mppx.charge({ amount: '0.005', description: 'SafeTrust apartment data access' })(webRequest)

    const response = await request(createApp({ config, charge }))
      .get('/api/apartments')

    expect(response.status).toBe(402)
    const challenge = Challenge.deserialize(response.headers['www-authenticate'])
    expect(challenge.request.amount).toBe('50000')
  })

  it('returns a payment challenge without looking up data when unpaid', async () => {
    const fetcher = vi.fn()
    const charge: ChargeRequest = vi.fn(async () => ({
      status: 402,
      challenge: new Response('payment required', {
        status: 402,
        headers: { 'WWW-Authenticate': 'Payment test-challenge' },
      }),
    }))

    const response = await request(createApp({ config, charge, fetcher }))
      .get('/api/apartments')

    expect(response.status).toBe(402)
    expect(response.headers['www-authenticate']).toMatch(/^Payment/)
    expect(fetcher).not.toHaveBeenCalled()
    expect(charge).toHaveBeenCalledOnce()
  })

  it('does not charge when the data lookup fails', async () => {
    const order: string[] = []
    const fetcher = vi.fn(async () => {
      order.push('lookup')
      return new Response('not found', { status: 404 })
    })
    const charge: ChargeRequest = vi.fn(async () => {
      order.push('charge')
      return { status: 200, withReceipt: (response: globalThis.Response) => response }
    })

    const response = await request(createApp({ config, charge, fetcher }))
      .get('/api/apartments/missing')
      .set('Authorization', 'Payment opaque-credential')

    expect(response.status).toBe(404)
    expect(order).toEqual(['lookup'])
    expect(charge).not.toHaveBeenCalled()
  })

  it('fetches data before charging and returns it with the receipt', async () => {
    const order: string[] = []
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      order.push('lookup')
      expect(String(url)).toBe('http://webhook:3000/internal/mpp/apartments?limit=1')
      return Response.json({ apartments: [{ id: 'apt-1' }] })
    })
    const charge: ChargeRequest = vi.fn(async () => {
      order.push('charge')
      return {
        status: 200,
        withReceipt: (response: globalThis.Response) => new Response(response.body, {
          status: response.status,
          headers: { 'content-type': 'application/json', 'payment-receipt': 'receipt-id' },
        }),
      }
    })

    const response = await request(createApp({ config, charge, fetcher }))
      .get('/api/apartments?limit=1')
      .set('Authorization', 'Payment opaque-credential')

    expect(response.status).toBe(200)
    expect(response.headers['payment-receipt']).toBe('receipt-id')
    expect(response.body).toEqual({ apartments: [{ id: 'apt-1' }] })
    expect(order).toEqual(['lookup', 'charge'])
  })

  it.each([
    ['/API/APARTMENTS?limit=1', 'http://webhook:3000/internal/mpp/apartments?limit=1'],
    ['/API/APARTMENTS/apt-1', 'http://webhook:3000/internal/mpp/apartments/apt-1'],
  ])('rewrites Express case-insensitive path %s for the internal lookup', async (path, expectedUrl) => {
    const fetcher = vi.fn(async () => Response.json({ data: true }))
    const charge: ChargeRequest = vi.fn(async () => ({
      status: 200,
      withReceipt: (response: globalThis.Response) => response,
    }))

    const response = await request(createApp({ config, charge, fetcher }))
      .get(path)
      .set('Authorization', 'Payment opaque-credential')

    expect(response.status).toBe(200)
    expect(fetcher).toHaveBeenCalledWith(
      expectedUrl,
      expect.objectContaining({ method: 'GET' }),
    )
  })
})
