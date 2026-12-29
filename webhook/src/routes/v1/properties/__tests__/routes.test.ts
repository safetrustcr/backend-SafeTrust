import express from 'express'
import request from 'supertest'
import { validateDiscoveryExtension } from '@x402/extensions/bazaar'
import { setPropertyPaymentMiddleware } from '../../../../middleware/x402-unless-authenticated'
import type { PropertyAvailabilityRow } from '../../../../repositories/property.repository'
import {
  findPropertyAvailability,
  searchProperties,
} from '../../../../repositories/property.repository'
import { setX402ResourceServer } from '../../../../config/x402'
import propertiesRouter from '../index'
import {
  authMiddleware,
  optionalAuthMiddleware,
} from '../../../../middleware/auth.middleware'

jest.mock('../../../../middleware/auth.middleware', () => ({
  authMiddleware: jest.fn(),
  optionalAuthMiddleware: jest.fn(),
}))

jest.mock('../../../../repositories/property.repository', () => ({
  findPropertyAvailability: jest.fn(),
  searchProperties: jest.fn(),
}))

const mockAuthMiddleware = authMiddleware as jest.Mock
const mockOptionalAuthMiddleware = optionalAuthMiddleware as jest.Mock

const PROPERTY_ID = '11111111-1111-4111-8111-111111111111'
const query = 'check_in=2099-12-15&check_out=2099-12-20&guests=4'
const originalX402Environment = {
  enabled: process.env.X402_ENABLED,
  network: process.env.STELLAR_NETWORK,
  payTo: process.env.SAFETRUST_PLATFORM_WALLET,
  publicBaseUrl: process.env.X402_PUBLIC_BASE_URL,
}
const property: PropertyAvailabilityRow = {
  id: PROPERTY_ID,
  name: 'Bay View',
  description: 'Quiet apartment',
  address: { city: 'San Juan' },
  property_type: 'apartment',
  nightly_price: '30.00',
  warranty_deposit: '45.00',
  bedrooms: 2,
  max_guests: 4,
  available: true,
}

function createApp(options: { trustProxy?: number } = {}) {
  const app = express()
  if (options.trustProxy !== undefined) app.set('trust proxy', options.trustProxy)
  app.use('/api/v1/properties', propertiesRouter)
  return app
}

function enableRealX402() {
  setPropertyPaymentMiddleware(null)
  setX402ResourceServer(null)
  process.env.X402_ENABLED = 'true'
  process.env.STELLAR_NETWORK = 'testnet'
  process.env.SAFETRUST_PLATFORM_WALLET =
    'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ'
  delete process.env.X402_PUBLIC_BASE_URL
}

function decodePaymentRequired(response: request.Response) {
  const raw = response.headers['payment-required']
  return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
}

describe('agent property routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockOptionalAuthMiddleware.mockImplementation((req, res, next) => {
      if (typeof req.headers.authorization !== 'string') {
        next()
        return
      }
      mockAuthMiddleware(req, res, next)
    })
    setPropertyPaymentMiddleware(
      (_req, res) => res.status(402).json({
        accepts: [{ amount: '0.001 USDC' }],
      })
    )
    mockAuthMiddleware.mockImplementation((req, res, next) => {
      if (req.headers.authorization === 'Bearer valid-token') {
        req.context = { uid: 'guest-1', tenantId: 'safetrust', roles: ['guest'] }
        next()
        return
      }
      res.status(401).json({ error: 'Unauthorized' })
    })
  })

  afterEach(() => {
    setPropertyPaymentMiddleware(null)
    setX402ResourceServer(null)
    if (originalX402Environment.enabled === undefined) delete process.env.X402_ENABLED
    else process.env.X402_ENABLED = originalX402Environment.enabled
    if (originalX402Environment.network === undefined) delete process.env.STELLAR_NETWORK
    else process.env.STELLAR_NETWORK = originalX402Environment.network
    if (originalX402Environment.payTo === undefined) delete process.env.SAFETRUST_PLATFORM_WALLET
    else process.env.SAFETRUST_PLATFORM_WALLET = originalX402Environment.payTo
    if (originalX402Environment.publicBaseUrl === undefined) delete process.env.X402_PUBLIC_BASE_URL
    else process.env.X402_PUBLIC_BASE_URL = originalX402Environment.publicBaseUrl
  })

  it('returns a payment challenge to anonymous callers', async () => {
    const response = await request(createApp()).get(`/api/v1/properties/search?${query}`)

    expect(response.status).toBe(402)
    expect(response.body.accepts).toEqual([{ amount: '0.001 USDC' }])
    expect(searchProperties).not.toHaveBeenCalled()
  })

  it('returns search quotes to a valid Firebase session without payment', async () => {
    ;(searchProperties as jest.Mock).mockResolvedValueOnce({
      rows: [property],
      hasMore: false,
    })

    const response = await request(createApp())
      .get(
        `/api/v1/properties/search?${query}&min_bedrooms=2&min_price=20.00&max_price=100.00&max_total_price=200.00&property_type=APARTMENT&pet_friendly=true`
      )
      .set('Authorization', 'Bearer valid-token')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      properties: [{
        id: PROPERTY_ID,
        name: 'Bay View',
        description: 'Quiet apartment',
        address: { city: 'San Juan' },
        property_type: 'apartment',
        bedrooms: 2,
        max_guests: 4,
        available: true,
        nights: 5,
        nightly_price: '30.00',
        total: '150.00',
        deposit: '45.00',
        asset: 'USDC',
      }],
      page: 1,
      limit: 20,
      has_more: false,
    })
    expect(searchProperties).toHaveBeenCalledWith(expect.objectContaining({
      minPrice: '20.00',
      maxPrice: '100.00',
      maxTotalPrice: '200.00',
      propertyType: ['apartment'],
      petFriendly: true,
    }))
  })

  it('returns 401 for an invalid token instead of attempting payment', async () => {
    const response = await request(createApp())
      .get(`/api/v1/properties/search?${query}`)
      .set('Authorization', 'Bearer expired-token')
      .set('x-payment', 'payment')

    expect(response.status).toBe(401)
    expect(searchProperties).not.toHaveBeenCalled()
  })

  it('validates input before requesting payment', async () => {
    const response = await request(createApp())
      .get('/api/v1/properties/search?check_in=2099-12-20&check_out=2099-12-15&guests=4')

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('validation_failed')
  })

  it.each([
    ['malformed total price', 'max_total_price=1.234'],
    ['unknown property type', 'property_type=castle'],
    ['empty property type', 'property_type=house,,cottage'],
  ])('rejects %s before requesting payment', async (_case, filter) => {
    const response = await request(createApp())
      .get(`/api/v1/properties/search?${query}&${filter}`)

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('validation_failed')
    expect(searchProperties).not.toHaveBeenCalled()
  })

  it('rejects pages that exceed the database function limit before payment', async () => {
    const response = await request(createApp())
      .get(`/api/v1/properties/search?${query}&page=100000000&limit=50`)

    expect(response.status).toBe(400)
    expect(response.body.fields.page).toBeDefined()
  })

  it('accepts the largest PostgreSQL integer for guest capacity', async () => {
    const response = await request(createApp())
      .get(`/api/v1/properties/search?${query.replace('guests=4', 'guests=2147483647')}`)

    expect(response.status).toBe(402)
  })

  it.each([
    ['search guests', `/api/v1/properties/search?${query.replace('guests=4', 'guests=2147483648')}`],
    ['search bedrooms', `/api/v1/properties/search?${query}&min_bedrooms=2147483648`],
    ['availability guests', `/api/v1/properties/${PROPERTY_ID}/availability?${query.replace('guests=4', 'guests=2147483648')}`],
  ])('rejects %s above PostgreSQL integer range before payment', async (_case, path) => {
    const response = await request(createApp()).get(path)

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('validation_failed')
    expect(searchProperties).not.toHaveBeenCalled()
    expect(findPropertyAvailability).not.toHaveBeenCalled()
  })

  it.each([
    ['search', `/api/v1/properties/search?${query}`],
    ['availability', `/api/v1/properties/${PROPERTY_ID}/availability?${query}`],
  ])('challenges anonymous %s requests through the real mounted x402 middleware', async (_case, path) => {
    enableRealX402()

    const response = await request(createApp()).get(path)

    expect(response.status).toBe(402)
    expect(searchProperties).not.toHaveBeenCalled()
    expect(findPropertyAvailability).not.toHaveBeenCalled()
  })

  it('publishes valid Bazaar discovery metadata for property search', async () => {
    enableRealX402()

    const response = await request(createApp()).get(`/api/v1/properties/search?${query}`)

    expect(response.status).toBe(402)
    const challenge = decodePaymentRequired(response)
    expect(challenge.resource.url).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/api\/v1\/properties\/search\?/
    )

    const bazaar = challenge.extensions?.bazaar
    expect(bazaar?.info?.input).toMatchObject({
      type: 'http',
      method: 'GET',
      queryParams: { check_in: '2027-03-10', check_out: '2027-03-15', guests: 2 },
    })
    expect(bazaar?.info?.output?.example?.properties?.[0]?.asset).toBe('USDC')
    expect(validateDiscoveryExtension(bazaar)).toEqual({ valid: true })
  })

  it.each(['', '/'])('publishes valid Bazaar discovery metadata for property availability (suffix "%s")', async (suffix) => {
    enableRealX402()

    const response = await request(createApp()).get(
      `/api/v1/properties/${PROPERTY_ID}/availability${suffix}?${query}`
    )

    expect(response.status).toBe(402)
    const challenge = decodePaymentRequired(response)
    expect(challenge.resource.url).toContain(
      `/api/v1/properties/${PROPERTY_ID}/availability${suffix}?`
    )

    const bazaar = challenge.extensions?.bazaar
    expect(bazaar?.routeTemplate).toBe('/api/v1/properties/:id/availability')
    expect(bazaar?.info?.input).toMatchObject({
      type: 'http',
      method: 'GET',
      pathParams: { id: PROPERTY_ID },
    })
    expect(bazaar?.info?.output?.example?.property_id).toBe(PROPERTY_ID)
    expect(validateDiscoveryExtension(bazaar)).toEqual({ valid: true })
  })

  it('advertises the public HTTPS resource URL behind a trusted proxy', async () => {
    enableRealX402()

    const response = await request(createApp({ trustProxy: 1 }))
      .get(`/api/v1/properties/search?${query}`)
      .set('Host', 'internal-webhook:3000')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-Host', 'api.safetrust.example')

    expect(response.status).toBe(402)
    const challenge = decodePaymentRequired(response)
    expect(challenge.resource.url).toMatch(
      /^https:\/\/api\.safetrust\.example\/api\/v1\/properties\/search\?/
    )
  })

  it('uses X402_PUBLIC_BASE_URL for the advertised resource URL', async () => {
    enableRealX402()
    process.env.X402_PUBLIC_BASE_URL = 'https://api.safetrust.example/'

    const response = await request(createApp()).get(`/api/v1/properties/search?${query}`)

    expect(response.status).toBe(402)
    const challenge = decodePaymentRequired(response)
    expect(challenge.resource.url).toMatch(
      /^https:\/\/api\.safetrust\.example\/api\/v1\/properties\/search\?/
    )
    await expect(
      request(createApp()).get(`/api/v1/properties/search?${query}`)
    ).resolves.toMatchObject({ status: 402 })
  })

  it('returns unavailable when reservation or hold overlap is found', async () => {
    ;(findPropertyAvailability as jest.Mock).mockResolvedValueOnce({
      ...property,
      available: false,
    })

    const response = await request(createApp())
      .get(`/api/v1/properties/${PROPERTY_ID}/availability?${query}`)
      .set('Authorization', 'Bearer valid-token')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      property_id: PROPERTY_ID,
      available: false,
      nights: 5,
      nightly_price: '30.00',
      total: '150.00',
      deposit: '45.00',
      asset: 'USDC',
    })
  })

  it('validates the property id before requesting payment', async () => {
    const response = await request(createApp())
      .get(`/api/v1/properties/not-a-uuid/availability?${query}`)

    expect(response.status).toBe(400)
    expect(response.body.error).toBe('validation_failed')
  })
})
