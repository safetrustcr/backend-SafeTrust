import { Router, type RequestHandler } from 'express'
import verifyMppInternalSignature from '../middleware/mpp-internal-signature.middleware'
import { getApartmentById, listApartments } from './apartments/list.handler'

const router = Router()
const verifySignature = verifyMppInternalSignature as RequestHandler

router.get('/apartments', verifySignature, listApartments as RequestHandler)
router.get<{ id: string }>('/apartments/:id', verifySignature, getApartmentById)

export default router
