import { RequestHandler, Router } from 'express'
import { requireRole } from '../../../middleware/require-role'
import { getSettlementStatusHandler } from './settlement-status.handler'

const router: Router = Router()

// Mounted under /api, which already requires a session (401). Each caller can
// only read the fees their own requests paid.
router.get(
  '/settlements/:proof_hash',
  requireRole(['guest']),
  getSettlementStatusHandler as unknown as RequestHandler
)

export default router
