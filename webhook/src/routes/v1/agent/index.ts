import { RequestHandler, Router } from 'express'
import { validate } from '../../../middleware/validate'
import { requireRole } from '../../../middleware/require-role'
import { updateAgentSpendingLimitsSchema } from '../../../validation'
import { getAgentLimitsHandler, putAgentLimitsHandler } from './limits.handler'

const router: Router = Router()

// Mounted under /api, which already requires a session (401). GET serves a user
// or an agent session; PUT is user-session only, enforced by requireRole and,
// for agent sessions that share a role, by the handler.
router.get('/limits', getAgentLimitsHandler as unknown as RequestHandler)
router.put(
  '/limits',
  requireRole(['guest', 'host', 'admin']),
  validate(updateAgentSpendingLimitsSchema),
  putAgentLimitsHandler as unknown as RequestHandler
)

export default router
