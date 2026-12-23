import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../../middleware/auth.middleware'
import { listApprovalRequests } from '../../../../services/agent-approval.service'
import { AuthError, ForbiddenError } from '../../../../utils/errors'
import { agentApprovalListQuerySchema } from '../../../../validation'

/**
 * GET /api/v1/agent/approvals - the guest's own approvals, for the website's
 * approvals page. Agents do not list here: an agent already knows the one
 * request it created and polls it by id.
 *
 * Without `status` the list is the live ones (pending first, then approved);
 * pass `status` to read history.
 */
export async function listApprovalHandler(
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
      throw new ForbiddenError('Only the guest can list their approval requests', {
        code: 'user_session_required',
      })
    }

    const params = agentApprovalListQuerySchema.parse(req.query ?? {})
    const approvals = await listApprovalRequests({
      userId: ctx.uid,
      tenantId: ctx.tenantId,
      ...(params.status ? { status: params.status } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    })

    res.status(200).json({ approvals })
  } catch (error) {
    next(error)
  }
}
