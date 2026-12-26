import { RequestHandler, Router } from 'express'
import { requireRole } from '../../../../middleware/require-role'
import { validate } from '../../../../middleware/validate'
import {
  agentApprovalDecisionSchema,
  agentApprovalListQuerySchema,
  agentApprovalParamsSchema,
  createAgentApprovalSchema,
} from '../../../../validation'
import { createApprovalHandler } from './create.handler'
import { decideApprovalHandler } from './decide.handler'
import { getApprovalHandler } from './get.handler'
import { listApprovalHandler } from './list.handler'

const router: Router = Router()

const asHandler = (handler: unknown): RequestHandler => handler as unknown as RequestHandler

// Mounted under /api, which already requires a session (401). Only a guest can
// hold a deposit, so the role guard refuses a host or admin session.
//
// Creating a request also needs an agent session and deciding one needs a user
// session. The handlers check `context.actor` for that, because the role list
// alone cannot tell an agent apart from the guest it speaks for.
router.post('/', requireRole(['guest']), validate(createAgentApprovalSchema), asHandler(createApprovalHandler))
router.get('/', requireRole(['guest']), validate(agentApprovalListQuerySchema, 'query'), asHandler(listApprovalHandler))
router.get('/:id', requireRole(['guest']), validate(agentApprovalParamsSchema, 'params'), asHandler(getApprovalHandler))
router.post(
  '/:id/approve',
  requireRole(['guest']),
  validate(agentApprovalParamsSchema, 'params'),
  validate(agentApprovalDecisionSchema),
  asHandler(decideApprovalHandler('approve'))
)
router.post(
  '/:id/decline',
  requireRole(['guest']),
  validate(agentApprovalParamsSchema, 'params'),
  validate(agentApprovalDecisionSchema),
  asHandler(decideApprovalHandler('decline'))
)

export default router
