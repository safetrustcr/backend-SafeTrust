import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { parseX402PublicBaseUrl } from '../config/x402-discovery'

export interface X402ResourceContextOptions {
  /**
   * The payment middleware is mounted inside a router, where req.path has the
   * mount prefix stripped. Use the original URL so route matching and the
   * Bazaar routeTemplate use the full public path.
   */
  fullPath?: boolean
}

/** Drops trailing slashes from the path so Bazaar path parameters still resolve. */
function withoutTrailingSlashes(url: string): string {
  const queryStart = url.indexOf('?')
  const pathEnd = queryStart === -1 ? url.length : queryStart
  let end = pathEnd
  while (end > 1 && url[end - 1] === '/') end -= 1
  return url.slice(0, end) + url.slice(pathEnd)
}

/**
 * Runs an @x402/express payment middleware with the request fields it uses to
 * advertise the resource URL (protocol, Host and URL path) normalized to the
 * public address. The original values are restored before the downstream route
 * handler runs, or when the payment middleware writes the response itself.
 */
export function invokeX402Middleware(
  middleware: RequestHandler,
  req: Request,
  res: Response,
  next: NextFunction,
  options: X402ResourceContextOptions = {}
): void {
  const originalUrl = req.url
  const originalHost = req.headers.host
  const ownProtocol = Object.getOwnPropertyDescriptor(req, 'protocol')

  let configuredBase: URL | undefined
  try {
    configuredBase = parseX402PublicBaseUrl(process.env.X402_PUBLIC_BASE_URL)
  } catch {
    // Invalid config is rejected at startup by getX402Config; never fail a
    // request because of it.
    configuredBase = undefined
  }

  let protocol = req.protocol
  let host = req.headers.host
  if (configuredBase) {
    protocol = configuredBase.protocol.replace(/:$/, '')
    host = configuredBase.host
  } else if (req.app?.get('trust proxy')) {
    // With trust proxy enabled, Express resolves req.protocol and req.host
    // from X-Forwarded-Proto and X-Forwarded-Host.
    protocol = req.protocol
    host = req.host || req.headers.host
  }

  let restored = false
  const restore = (): void => {
    if (restored) return
    restored = true
    if (options.fullPath) req.url = originalUrl
    if (originalHost === undefined) delete req.headers.host
    else req.headers.host = originalHost
    if (ownProtocol) Object.defineProperty(req, 'protocol', ownProtocol)
    else delete (req as { protocol?: unknown }).protocol
  }

  if (options.fullPath) req.url = withoutTrailingSlashes(req.originalUrl)
  if (host !== undefined) req.headers.host = host
  if (protocol !== req.protocol) {
    Object.defineProperty(req, 'protocol', {
      configurable: true,
      enumerable: true,
      get: () => protocol,
    })
  }

  res.once('finish', restore)
  res.once('close', restore)

  try {
    middleware(req, res, (error?: unknown) => {
      restore()
      next(error)
    })
  } catch (error) {
    restore()
    next(error)
  }
}
