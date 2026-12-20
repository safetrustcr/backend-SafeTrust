import { createHmac, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'

interface MppInternalRequest extends Request {
  rawBody?: Buffer
}

const REPLAY_WINDOW_MS = 5 * 60 * 1_000
const TIMESTAMP_PATTERN = /^[0-9]+$/
const SIGNATURE_PATTERN = /^[a-f0-9]{64}$/i

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function isConfiguredSecret(secret: string | undefined): secret is string {
  return Boolean(
    secret &&
      secret.length >= 32 &&
      !/placeholder|your[-_ ]|replace|change[-_ ]?me|example|<|>/i.test(secret),
  )
}

function canonicalRequest(method: string, path: string, timestamp: string, body: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${method.toUpperCase()}\n${path}\n${timestamp}\n`, 'utf8'),
    body,
  ])
}

export function verifyMppInternalSignature(
  req: MppInternalRequest,
  res: Response,
  next: NextFunction,
): void {
  if (process.env.MPP_ENABLED !== 'true') {
    res.status(404).json({ error: 'MPP internal route not found' })
    return
  }

  const secret = process.env.MPP_INTERNAL_SECRET?.trim()
  if (!isConfiguredSecret(secret)) {
    console.error('[mpp-internal-auth] MPP_INTERNAL_SECRET is missing or invalid')
    res.status(503).json({ error: 'Internal payment service is not configured' })
    return
  }

  const timestamp = headerValue(req.headers['x-mpp-timestamp'])
  const signature = headerValue(req.headers['x-mpp-signature'])
  if (!timestamp || !signature || !TIMESTAMP_PATTERN.test(timestamp) || !SIGNATURE_PATTERN.test(signature)) {
    res.status(401).json({ error: 'Missing or invalid MPP signature headers' })
    return
  }

  const parsedTimestamp = Number(timestamp)
  if (
    !Number.isSafeInteger(parsedTimestamp) ||
    Math.abs(Date.now() - parsedTimestamp) > REPLAY_WINDOW_MS
  ) {
    res.status(401).json({ error: 'MPP signature timestamp expired or invalid' })
    return
  }

  const body = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0)
  const expected = createHmac('sha256', secret)
    .update(canonicalRequest(req.method, req.originalUrl, timestamp, body))
    .digest()
  const received = Buffer.from(signature, 'hex')

  if (received.length !== expected.length || !timingSafeEqual(expected, received)) {
    res.status(401).json({ error: 'Invalid MPP internal signature' })
    return
  }

  next()
}

export default verifyMppInternalSignature
