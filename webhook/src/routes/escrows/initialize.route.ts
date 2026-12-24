import { Router, Request, Response, NextFunction, RequestHandler } from 'express'
import { paymentMiddleware } from '@x402/express'
import { initializeEscrowHandler } from './initialize.handler'
import { authMiddleware } from '../../middleware/auth.middleware'
import { apiRouteIpRateLimit } from '../../middleware/rate-limit'
import {
  consumeVerifiedPayer,
  getX402Config,
  getActiveX402ResourceServer,
} from '../../config/x402'
import { validate } from '../../middleware/validate'
import { ServiceUnavailableError } from '../../utils/errors'
import { escrowInitializationSchema } from '../../validation'
import {
  ESCROW_INITIALIZE_ROUTE,
  escrowInitializeRouteMetadata,
} from '../../config/x402-discovery'
import { invokeX402Middleware } from '../../middleware/x402-resource-context'

const router = Router()

let cachedPaymentMiddleware: RequestHandler | null = null

/**
 * Builds the @x402/express payment middleware for /api/escrows/initialize.
 */
export function buildPaymentMiddleware(): RequestHandler {
  const config = getX402Config()
  const server = getActiveX402ResourceServer()

  return paymentMiddleware(
    {
      [ESCROW_INITIALIZE_ROUTE]: {
        accepts: [
          {
            scheme: 'exact',
            price: config.price,
            network: config.network,
            payTo: config.payTo,
          },
        ],
        ...escrowInitializeRouteMetadata(config.network),
        description: 'SafeTrust escrow initialization fee',
        mimeType: 'application/json',
        unpaidResponseBody: async () => {
          const requirements = await server.buildPaymentRequirementsFromOptions(
            [
              {
                scheme: 'exact',
                price: config.price,
                network: config.network,
                payTo: config.payTo,
              },
            ],
            {}
          )
          const body = await server.createPaymentRequiredResponse(
            requirements,
            {
              url: '/api/escrows/initialize',
              description: 'SafeTrust escrow initialization fee',
              mimeType: 'application/json',
            },
            'Payment Required',
            escrowInitializeRouteMetadata(config.network).extensions
          )
          return {
            contentType: 'application/json',
            body,
          }
        },
      },
    },
    server,
    undefined,
    undefined,
    false
  ) as unknown as RequestHandler
}

/**
 * Test seam to get or override the payment middleware instance.
 */
export function getPaymentMiddleware(): RequestHandler {
  if (cachedPaymentMiddleware) {
    return cachedPaymentMiddleware
  }
  cachedPaymentMiddleware = buildPaymentMiddleware()
  return cachedPaymentMiddleware
}

export function setPaymentMiddleware(mw: RequestHandler | null): void {
  cachedPaymentMiddleware = mw
}

router.post(
  '/api/escrows/initialize',
  apiRouteIpRateLimit,
  (req: Request, res: Response, next: NextFunction) => {
    if (process.env.X402_ENABLED !== 'true') {
      // Fails closed with a typed 503 so the shared error handler owns the
      // response shape (Issue #815): route modules never build error bodies.
      next(
        new ServiceUnavailableError('x402 payments are disabled', {
          code: 'feature_unavailable',
        })
      )
      return
    }

    next()
  },
  validate(escrowInitializationSchema),
  (req: Request, res: Response, next: NextFunction) => {
    // The paid path trusts only PAYMENT-SIGNATURE (x402 v2).
    // Discard legacy x-payment so it cannot satisfy the payment gate.
    delete req.headers['x-payment']

    res.on('finish', () => {
      const sig = req.headers['payment-signature']
      if (typeof sig === 'string') {
        consumeVerifiedPayer(sig)
      }
    })

    invokeX402Middleware(getPaymentMiddleware(), req, res, next)
  },
  authMiddleware as unknown as RequestHandler,
  initializeEscrowHandler
)

export default router
module.exports = router
module.exports.default = router
module.exports.buildPaymentMiddleware = buildPaymentMiddleware
module.exports.getPaymentMiddleware = getPaymentMiddleware
module.exports.setPaymentMiddleware = setPaymentMiddleware
