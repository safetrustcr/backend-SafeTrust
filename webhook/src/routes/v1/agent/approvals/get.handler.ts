import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../../middleware/auth.middleware'
import { getApprovalRequest } from '../../../../services/agent-approval.service'
import { AuthError } from '../../../../utils/errors'

/**
 * GET /api/v1/agent/approvals/:id - the agent polls this until its request is
 * answered, so it never has to guess whether the guest said yes.
 */
export async function getApprovalHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const ctx = req.context
    if (!ctx) {
      throw new AuthError()
    }

    const approval = await getApprovalRequest({
      approvalId: String(req.params.id),
      userId: ctx.uid,
      tenantId: ctx.tenantId,
      actor: ctx.actor === 'agent' ? 'agent' : 'user',
    })

    res.status(200).json(approval)
  } catch (error) {
    next(error)
  }
}
