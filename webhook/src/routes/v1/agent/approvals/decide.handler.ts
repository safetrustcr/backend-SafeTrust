import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../../middleware/auth.middleware'
import { decideApproval } from '../../../../services/agent-approval.service'
import { AuthError, ForbiddenError } from '../../../../utils/errors'
import { agentApprovalDecisionSchema } from '../../../../validation'

/**
 * POST /api/v1/agent/approvals/:id/approve and .../decline.
 *
 * User sessions only, even if the agent presents a token for the same guest:
 * an agent that can answer its own request has not asked anyone. The session
 * on the token is what makes this the human's decision.
 */
export function decideApprovalHandler(decision: 'approve' | 'decline') {
  return async function handleDecision(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const ctx = req.context
      if (!ctx) {
        throw new AuthError()
      }
      if (ctx.actor === 'agent') {
        throw new ForbiddenError(
          'A deposit approval can only be answered by the guest, not by an agent session',
          { code: 'user_session_required' }
        )
      }

      agentApprovalDecisionSchema.parse(req.body ?? {})

      const approval = await decideApproval({
        approvalId: String(req.params.id),
        userId: ctx.uid,
        tenantId: ctx.tenantId,
        decision,
        ip: req.ip ?? null,
      })

      res.status(200).json(approval)
    } catch (error) {
      next(error)
    }
  }
}
