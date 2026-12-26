import { Router, type Request, type RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import { authMiddleware } from '../../middleware/auth.middleware'
import { requireRole } from '../../middleware/require-role'
import { requireX402Enabled } from '../../middleware/x402-payment.middleware'
import { x402UnlessAuthenticated } from '../../middleware/x402-unless-authenticated'
import { APARTMENT_DETAIL_ROUTE, APARTMENT_LIST_ROUTE } from '../../config/x402-discovery'
import { validate } from '../../middleware/validate'
import {
  apartmentParamsSchema,
  apartmentListQuerySchema,
  createApartmentSchema,
  createListingReportSchema,
} from '../../validation'
import { listApartments, createApartment, getApartmentById } from './list.handler'
import { createReportHandler } from './report.handler'

const router = Router()
const reportRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS' },
})

function hasX402PaymentHeader(req: Request): boolean {
  return [
    'payment-signature',
    'x-payment',
    'x-payment-protocol',
    'x-payment-required',
  ].some((name) => req.headers[name] !== undefined)
}

// routeKey must be the full public path: x402 matches it against the original
// URL, and an unmatched route is served without payment.
function x402OrAuth(routeKey: string): RequestHandler {
  const paymentMiddleware = x402UnlessAuthenticated(0.005, routeKey)

  return (req, res, next) => {
    if (process.env.X402_ENABLED === 'true') {
      paymentMiddleware(req, res, next)
      return
    }

    if (hasX402PaymentHeader(req)) {
      requireX402Enabled(req, res, next)
      return
    }

    void authMiddleware(req, res, next)
  }
}

router.get(
  '/',
  validate(apartmentListQuerySchema, 'query'),
  x402OrAuth(APARTMENT_LIST_ROUTE),
  listApartments
)
router.post(
  '/',
  authMiddleware,
  requireRole(['host', 'admin']),
  validate(createApartmentSchema),
  createApartment as RequestHandler
)
router.get(
  '/:id',
  validate(apartmentParamsSchema, 'params'),
  x402OrAuth(APARTMENT_DETAIL_ROUTE),
  getApartmentById
)
router.post(
  '/:id/reports',
  reportRateLimit,
  authMiddleware,
  requireRole(['guest', 'host']),
  validate(createListingReportSchema),
  createReportHandler as unknown as RequestHandler
)

export default router
