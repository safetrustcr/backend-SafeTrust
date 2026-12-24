import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../../middleware/auth.middleware'
import { listApprovalRequests } from '../../../../services/agent-approval.service'
import { AuthError } from '../../../../utils/errors'

/**
 * GET /api/v1/agent/approvals - the guest's inbox of agent deposit questions.
 */
export async function listApprovalsHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const ctx = req.context
    if (!ctx) {
      throw new AuthError()
    }

    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined

    const page = await listApprovalRequests({
      userId: ctx.uid,
      tenantId: ctx.tenantId,
      limit: Number.isFinite(limit) ? limit : undefined,
      cursor,
    })

    res.status(200).json(page)
  } catch (error) {
    next(error)
  }
}
