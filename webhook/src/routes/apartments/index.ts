import { RequestHandler, Router } from 'express'
import { requireRole } from '../../middleware/require-role'
import { listApartments, createApartment, getApartmentById } from './list.handler'
import { createReportHandler } from './report.handler'

const router = Router()

router.get('/', listApartments)
router.post('/', requireRole(['host', 'admin']), createApartment as RequestHandler)
router.get('/:id', getApartmentById)
router.post('/:id/reports', requireRole(['guest', 'host']), createReportHandler as unknown as RequestHandler)

export default router
