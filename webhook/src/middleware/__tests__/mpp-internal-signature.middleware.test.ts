import crypto from 'crypto'
import express from 'express'
import request from 'supertest'
import { verifyMppInternalSignature } from '../mpp-internal-signature.middleware'

const secret = 'internal-signature-test-secret-at-least-32-chars'
const routePath = '/internal/mpp/test'

function createApp() {
  const app = express()
  app.use(express.json({
    verify: (req: any, _res, body) => {
      req.rawBody = body
    },
  }))
  app.post(routePath, verifyMppInternalSignature, (_req, res) => res.status(200).json({ ok: true }))
  return app
}

function signatureFor(body: string, timestamp: string, path = routePath) {
  const canonical = `POST\n${path}\n${timestamp}\n${body}`
  return crypto.createHmac('sha256', secret).update(canonical).digest('hex')
}

describe('MPP internal request signature', () => {
  const previousEnabled = process.env.MPP_ENABLED
  const previousSecret = process.env.MPP_INTERNAL_SECRET

  beforeEach(() => {
    process.env.MPP_ENABLED = 'true'
    process.env.MPP_INTERNAL_SECRET = secret
  })

  afterAll(() => {
    if (previousEnabled === undefined) delete process.env.MPP_ENABLED
    else process.env.MPP_ENABLED = previousEnabled
    if (previousSecret === undefined) delete process.env.MPP_INTERNAL_SECRET
    else process.env.MPP_INTERNAL_SECRET = previousSecret
  })

  it('accepts a signed request', async () => {
    const body = JSON.stringify({ apartmentId: 'apt-1' })
    const timestamp = String(Date.now())
    const response = await request(createApp())
      .post(routePath)
      .set('x-mpp-timestamp', timestamp)
      .set('x-mpp-signature', signatureFor(body, timestamp))
      .set('content-type', 'application/json')
      .send(body)

    expect(response.status).toBe(200)
  })

  it('uses the normalized shared secret for signature verification', async () => {
    process.env.MPP_INTERNAL_SECRET = ` ${secret}\n`
    const body = JSON.stringify({ apartmentId: 'apt-1' })
    const timestamp = String(Date.now())
    const response = await request(createApp())
      .post(routePath)
      .set('x-mpp-timestamp', timestamp)
      .set('x-mpp-signature', signatureFor(body, timestamp))
      .set('content-type', 'application/json')
      .send(body)

    expect(response.status).toBe(200)
  })

  it('rejects unsigned, expired and modified requests', async () => {
    const app = createApp()
    const unsigned = await request(app).post(routePath).send({ ok: true })
    expect(unsigned.status).toBe(401)

    const body = JSON.stringify({ ok: true })
    const expiredTimestamp = String(Date.now() - 6 * 60 * 1_000)
    const expired = await request(app)
      .post(routePath)
      .set('x-mpp-timestamp', expiredTimestamp)
      .set('x-mpp-signature', signatureFor(body, expiredTimestamp))
      .set('content-type', 'application/json')
      .send(body)
    expect(expired.status).toBe(401)

    const timestamp = String(Date.now())
    const modified = await request(app)
      .post(routePath)
      .set('x-mpp-timestamp', timestamp)
      .set('x-mpp-signature', signatureFor(body, timestamp))
      .set('content-type', 'application/json')
      .send(JSON.stringify({ ok: false }))
    expect(modified.status).toBe(401)
  })

  it('refuses requests if the shared secret is unset', async () => {
    delete process.env.MPP_INTERNAL_SECRET
    const response = await request(createApp()).post(routePath).send({ ok: true })
    expect(response.status).toBe(503)
  })
})
