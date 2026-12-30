import { NextFunction, Request, RequestHandler, Response, Router } from 'express'
import { paymentMiddleware } from '@x402/express'
import { getActiveX402ResourceServer, getX402Config } from '../../../config/x402'
import { optionalAuthMiddleware } from '../../../middleware/auth.middleware'
import { publicRateLimit } from '../../../middleware/rate-limit'
import { validate } from '../../../middleware/validate'
import {
  requireAgentPerCallLimit,
  requireX402Enabled,
} from '../../../middleware/x402-payment.middleware'
import { toX402Price, usdcPriceToBaseUnits } from '../../../lib/usdc-price'
import { findPropertyExists } from '../../../repositories/property.repository'
import { NotFoundError } from '../../../utils/errors'
import {
  propertyAvailabilityParamsSchema,
  propertyAvailabilityQuerySchema,
} from '../../../validation'
import { getBookingConditionsHandler } from './booking-conditions.handler'
import { getPropertyVerificationHandler } from './verification.handler'

export const AGENT_SERVICE_PRICE_USDC = 0.005

const paymentMiddlewares = new Map<string, RequestHandler>()

export function setAgentServicePaymentMiddleware(
  middleware: RequestHandler | null,
  routeKey = '*'
): void {
  if (middleware) paymentMiddlewares.set(routeKey, middleware)
  else if (routeKey === '*') paymentMiddlewares.clear()
  else paymentMiddlewares.delete(routeKey)
}

function getAgentServicePaymentMiddleware(
  price: number,
  routeKey: string,
  description: string
): RequestHandler {
  const config = getX402Config()
  const cacheKey = `${routeKey}:${price}:${config.network}:${config.payTo}`
  const wildcardInjected = paymentMiddlewares.get('*')
  if (wildcardInjected) return wildcardInjected
  const injected = paymentMiddlewares.get(routeKey)
  if (injected) return injected
  if (paymentMiddlewares.has(cacheKey)) return paymentMiddlewares.get(cacheKey)!

  const server = getActiveX402ResourceServer()
  const middleware = paymentMiddleware(
    {
      [routeKey]: {
        accepts: [
          {
            scheme: 'exact',
            price: toX402Price(price),
            network: config.network,
            payTo: config.payTo,
          },
        ],
        description,
        mimeType: 'application/json',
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

function x402AgentServiceGate(
  price: number,
  routeKey: string,
  description: string
): RequestHandler {
  // Fail at startup, when routes are registered, instead of on a paid request.
  usdcPriceToBaseUnits(price)

  return (req: Request, res: Response, next: NextFunction): void => {
    const injected = paymentMiddlewares.get(routeKey) ?? paymentMiddlewares.get('*')
    if (injected) {
      injected(req, res, next)
      return
    }
    const middleware = getAgentServicePaymentMiddleware(price, routeKey, description)
    middleware(req, res, next)
  }
}

async function ensurePropertyExists(
  req: Request<{ id: string }>,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const exists = await findPropertyExists(req.params.id)
    if (!exists) {
      next(new NotFoundError('Property not found'))
      return
    }
    next()
  } catch (error) {
    next(error)
  }
}

const router: Router = Router()

router.use(publicRateLimit)

router.get(
  '/properties/:id/verification',
  validate(propertyAvailabilityParamsSchema, 'params'),
  requireX402Enabled,
  ensurePropertyExists,
  optionalAuthMiddleware,
  requireAgentPerCallLimit(AGENT_SERVICE_PRICE_USDC),
  x402AgentServiceGate(
    AGENT_SERVICE_PRICE_USDC,
    'GET /properties/:id/verification',
    'SafeTrust property details verification'
  ),
  getPropertyVerificationHandler
)

router.get(
  '/properties/:id/booking-conditions',
  validate(propertyAvailabilityParamsSchema, 'params'),
  validate(propertyAvailabilityQuerySchema, 'query'),
  requireX402Enabled,
  ensurePropertyExists,
  optionalAuthMiddleware,
  requireAgentPerCallLimit(AGENT_SERVICE_PRICE_USDC),
  x402AgentServiceGate(
    AGENT_SERVICE_PRICE_USDC,
    'GET /properties/:id/booking-conditions',
    'SafeTrust booking conditions check'
  ),
  getBookingConditionsHandler
)

export default router
