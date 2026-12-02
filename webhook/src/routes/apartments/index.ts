import { RequestHandler, Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { requireRole } from '../../middleware/require-role'
import { validate } from '../../middleware/validate'
import {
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

router.get('/', validate(apartmentListQuerySchema, 'query'), listApartments)
router.post(
  '/',
  requireRole(['host', 'admin']),
  validate(createApartmentSchema),
  createApartment as RequestHandler
)
router.get('/:id', getApartmentById)
router.post(
  '/:id/reports',
  reportRateLimit,
  requireRole(['guest', 'host']),
  validate(createListingReportSchema),
  createReportHandler as unknown as RequestHandler
)

export default router
