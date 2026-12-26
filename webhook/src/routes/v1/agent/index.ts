import { RequestHandler, Router } from 'express'
import { validate } from '../../../middleware/validate'
import { requireRole } from '../../../middleware/require-role'
import { updateAgentSpendingLimitsSchema } from '../../../validation'
import { AuthError, ForbiddenError } from '../../../utils/errors'
import { agentActivityHandler } from './activity.handler'
import { getAgentLimitsHandler, putAgentLimitsHandler } from './limits.handler'

const router: Router = Router()

router.get('/activity', (req, res, next) => {
  if (!req.context) {
    next(new AuthError('Authentication required'))
    return
  }
  if (req.context.actor !== 'user') {
    next(new ForbiddenError('User session required'))
    return
  }
  void agentActivityHandler(req, res, next)
})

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
