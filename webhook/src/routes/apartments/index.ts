import { Router, type Request, type RequestHandler } from 'express'
import { rateLimit } from 'express-rate-limit'
import { authMiddleware } from '../../middleware/auth.middleware'
import { requireRole } from '../../middleware/require-role'
import { requireX402Enabled } from '../../middleware/x402-payment.middleware'
import { x402UnlessAuthenticated } from '../../middleware/x402-unless-authenticated'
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
  x402OrAuth('GET /'),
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
  x402OrAuth('GET /:id'),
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
