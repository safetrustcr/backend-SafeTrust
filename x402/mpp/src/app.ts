import express, { type Express, type Request as ExpressRequest } from 'express'
import rateLimit from 'express-rate-limit'
import helmet from 'helmet'
import type { MppConfig } from './config.js'
import { internalRequestHeaders } from './internal-request.js'

interface ChargeResult {
  status: number
  challenge?: globalThis.Response
  withReceipt?: (response: globalThis.Response) => globalThis.Response
}

export type ChargeRequest = (request: globalThis.Request) => Promise<ChargeResult>

interface AppOptions {
  config: MppConfig
  charge?: ChargeRequest
  fetcher?: typeof fetch
}

async function copyWebResponse(response: globalThis.Response, res: express.Response): Promise<void> {
  res.status(response.status)
  response.headers.forEach((value, key) => res.setHeader(key, value))
  res.send(await response.text())
}

function hasPaymentCredential(req: ExpressRequest): boolean {
  return /^Payment\s+\S+$/i.test(req.get('authorization') ?? '')
}

function requestForMpp(req: ExpressRequest): globalThis.Request {
  const host = req.get('host') ?? 'localhost'
  const protocol = req.protocol || 'http'
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value)
    else if (Array.isArray(value)) headers.set(name, value.join(', '))
  }
  return new globalThis.Request(`${protocol}://${host}${req.originalUrl}`, {
    method: req.method,
    headers,
  })
}

function internalDataPath(req: ExpressRequest): string {
  const url = new URL(req.originalUrl, 'http://localhost')
  const internalPath = url.pathname.replace(/^\/api\/apartments/i, '/internal/mpp/apartments')
  return `${internalPath}${url.search}`
}

async function sendChallenge(charge: ChargeRequest, request: Request, res: express.Response): Promise<void> {
  const result = await charge(request)
  if (result.status !== 402 || !result.challenge) {
    throw new Error('MPP server did not return a payment challenge for an unpaid request')
  }
  await copyWebResponse(result.challenge, res)
}

export function createApp({ config, charge, fetcher = fetch }: AppOptions): Express {
  const app = express()
  app.set('trust proxy', false)
  app.use(helmet())
  app.use(rateLimit({ windowMs: 60_000, limit: 100, standardHeaders: 'draft-8', legacyHeaders: false }))

  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', enabled: config.enabled })
  })

  const handlePaidService: express.RequestHandler = async (req, res) => {
    if (!config.enabled || !charge || !config.internalSecret) {
      res.status(503).json({ error: 'MPP service is disabled' })
      return
    }

    const mppRequest = requestForMpp(req)
    if (!hasPaymentCredential(req)) {
      await sendChallenge(charge, mppRequest, res)
      return
    }

    const path = internalDataPath(req)
    const timestamp = String(Date.now())
    const headers = internalRequestHeaders(req.method, path, '', config.internalSecret, Number(timestamp))
    let dataResponse: globalThis.Response
    try {
      dataResponse = await fetcher(`${config.webhookUrl}${path}`, {
        method: req.method,
        headers,
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      console.error('[mpp] Internal data lookup failed:', error)
      res.status(502).json({ error: 'Data service unavailable' })
      return
    }

    if (!dataResponse.ok) {
      res.status(dataResponse.status)
      dataResponse.headers.forEach((value, key) => res.setHeader(key, value))
      res.send(await dataResponse.text())
      return
    }

    let data: unknown
    try {
      data = await dataResponse.json()
    } catch (error) {
      console.error('[mpp] Internal data response was not valid JSON:', error)
      res.status(502).json({ error: 'Invalid data service response' })
      return
    }

    const result = await charge(mppRequest)
    if (result.status === 402 && result.challenge) {
      await copyWebResponse(result.challenge, res)
      return
    }
    if (!result.withReceipt) {
      throw new Error(`MPP payment processing returned unexpected status ${result.status}`)
    }

    await copyWebResponse(result.withReceipt(globalThis.Response.json(data)), res)
  }

  app.get('/api/apartments', handlePaidService)
  app.get('/api/apartments/:id', handlePaidService)

  return app
}
