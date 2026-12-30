import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../../middleware/auth.middleware'
import { isAgentOwnAccount } from '../../../../lib/stellar-wallet'
import { createApprovalRequest } from '../../../../services/agent-approval.service'
import { AuthError, ConflictError, ForbiddenError } from '../../../../utils/errors'
import { createAgentApprovalSchema } from '../../../../validation'

/**
 * POST /api/v1/agent/approvals - an agent session asks the guest to approve a
 * deposit. Only `reservation_id` is accepted: the amounts come from the
 * reservation and the apartment, never from the agent.
 */
export async function createApprovalHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const ctx = req.context
    if (!ctx) {
      throw new AuthError()
    }
    if (ctx.actor !== 'agent') {
      throw new ForbiddenError('Only an agent session can request a deposit approval', {
        code: 'agent_session_required',
      })
    }

    // Nobody could answer it: an agent may not decide, and its own account has
    // no other user. /submit does not ask for one there.
    if (isAgentOwnAccount(ctx.uid, ctx.agentWallet)) {
      throw new ConflictError('An agent paying from its own account needs no approval; submit the deposit', {
        code: 'approval_not_required',
      })
    }

    const body = createAgentApprovalSchema.parse(req.body ?? {})

    const { approval, created } = await createApprovalRequest({
      reservationId: body.reservation_id,
      userId: ctx.uid,
      tenantId: ctx.tenantId,
      agentWallet: ctx.agentWallet ?? null,
      ip: req.ip ?? null,
    })

    res.status(created ? 201 : 200).json(approval)
  } catch (error) {
    next(error)
  }
}
