import { NextFunction, Request, RequestHandler, Response } from 'express'
import { paymentMiddleware } from '@x402/express'
import { optionalAuthMiddleware } from './auth.middleware'
import { getActiveX402ResourceServer, getX402Config } from '../config/x402'
import {
  PROPERTY_AVAILABILITY_ROUTE,
  PROPERTY_SEARCH_ROUTE,
  propertyAvailabilityRouteMetadata,
  propertySearchRouteMetadata,
} from '../config/x402-discovery'
import { toX402Price, usdcPriceToBaseUnits } from '../lib/usdc-price'
import { invokeX402Middleware } from './x402-resource-context'

const paymentMiddlewares = new Map<string, RequestHandler>()

function hasVerifiedSession(req: Request): boolean {
  const context = req.context
  return typeof context?.uid === 'string'
    && context.uid.length > 0
    && typeof context.tenantId === 'string'
    && context.tenantId.length > 0
    && Array.isArray(context.roles)
}

export function setPropertyPaymentMiddleware(
  middleware: RequestHandler | null,
  routeKey = '*'
): void {
  if (middleware) paymentMiddlewares.set(routeKey, middleware)
  else paymentMiddlewares.delete(routeKey)
}

function routeMetadata(routeKey: string, network: string) {
  switch (routeKey) {
    case PROPERTY_SEARCH_ROUTE:
      return propertySearchRouteMetadata(network)
    case PROPERTY_AVAILABILITY_ROUTE:
      return propertyAvailabilityRouteMetadata(network)
    default:
      // Routes without their own Bazaar metadata must not advertise another route's.
      return { description: 'SafeTrust API access', mimeType: 'application/json' }
  }
}

function getPropertyPaymentMiddleware(
  price: number,
  routeKey: string
): RequestHandler {
  const injected = paymentMiddlewares.get(routeKey) ?? paymentMiddlewares.get('*')
  if (injected) return injected

  const config = getX402Config()
  const cacheKey = `${routeKey}:${price}:${config.network}`
  if (paymentMiddlewares.has(cacheKey)) return paymentMiddlewares.get(cacheKey)!

  const server = getActiveX402ResourceServer()
  const metadata = routeMetadata(routeKey, config.network)
  const middleware = paymentMiddleware(
    {
      [routeKey]: {
        accepts: [{
          scheme: 'exact',
          price: toX402Price(price),
          network: config.network,
          payTo: config.payTo,
        }],
        ...metadata,
      },
    },
    server,
    undefined,
    undefined,
    false
  ) as unknown as RequestHandler
  paymentMiddlewares.set(cacheKey, middleware)
  return middleware
}

export function x402UnlessAuthenticated(
  price: number,
  routeKey = PROPERTY_SEARCH_ROUTE
): RequestHandler {
  // Fail at startup, when routes are registered, instead of on a paid request.
  usdcPriceToBaseUnits(price)

  return (req: Request, res: Response, next: NextFunction): void => {
    if (hasVerifiedSession(req)) {
      next()
      return
    }

    void Promise.resolve(
      optionalAuthMiddleware(req, res, (error?: unknown) => {
        if (error) {
          next(error)
          return
        }
        if (res.headersSent) return
        if (!req.context) {
          const injected = paymentMiddlewares.get(routeKey) ?? paymentMiddlewares.get('*')
          if (injected) {
            injected(req, res, next)
            return
          }
          const requirePayment = getPropertyPaymentMiddleware(price, routeKey)
          invokeX402Middleware(requirePayment, req, res, next, { fullPath: true })
          return
        }
        next()
      })
    ).catch(next)
  }
}
