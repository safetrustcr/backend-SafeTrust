import { createHmac } from 'node:crypto'

export const INTERNAL_TIMESTAMP_HEADER = 'x-mpp-timestamp'
export const INTERNAL_SIGNATURE_HEADER = 'x-mpp-signature'

export function internalRequestSignature(
  method: string,
  path: string,
  timestamp: string,
  body: string,
  secret: string,
): string {
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${body}`
  return createHmac('sha256', secret).update(canonical, 'utf8').digest('hex')
}

export function internalRequestHeaders(
  method: string,
  path: string,
  body: string,
  secret: string,
  now = Date.now(),
): Headers {
  const timestamp = String(now)
  return new Headers({
    [INTERNAL_TIMESTAMP_HEADER]: timestamp,
    [INTERNAL_SIGNATURE_HEADER]: internalRequestSignature(method, path, timestamp, body, secret),
    'content-type': 'application/json',
  })
}
