import { Router, type RequestHandler } from 'express'
import verifyMppInternalSignature from '../middleware/mpp-internal-signature.middleware'
import { validate } from '../middleware/validate'
import { apartmentListQuerySchema, apartmentParamsSchema } from '../validation'
import { getApartmentById, listApartments } from './apartments/list.handler'

const router = Router()
const verifySignature = verifyMppInternalSignature as RequestHandler

router.get(
  '/apartments',
  verifySignature,
  validate(apartmentListQuerySchema, 'query'),
  listApartments as RequestHandler
)
router.get<{ id: string }>(
  '/apartments/:id',
  verifySignature,
  validate(apartmentParamsSchema, 'params'),
  getApartmentById
)

export default router
