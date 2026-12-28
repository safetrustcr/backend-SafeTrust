'use strict'

import { NextFunction, Response } from 'express'

import { AuthenticatedRequest } from '../../../middleware/auth.middleware'
import { AuthError, ForbiddenError } from '../../../utils/errors'
import {
  getAgentSpendingLimits,
  upsertAgentSpendingLimits,
} from '../../../services/agent-spending-limits.service'

/**
 * GET /api/v1/agent/limits — the caller's stored spending limits, or the
 * platform defaults when no row exists. Served to a user or an agent session.
 */
export async function getAgentLimitsHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const context = req.context
    if (!context) {
      throw new AuthError('Authentication required')
    }
    res.status(200).json(await getAgentSpendingLimits(context.uid))
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/v1/agent/limits — validate and upsert the caller's spending limits.
 * User sessions only: an agent may read its limits but never change them.
 */
export async function putAgentLimitsHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const context = req.context
    if (!context) {
      throw new AuthError('Authentication required')
    }
    if (context.actor === 'agent') {
      throw new ForbiddenError('Agent sessions cannot change spending limits')
    }
    const body = req.body as {
      max_per_call: string
      session_budget: string
      max_deposit: string
    }
    res.status(200).json(
      await upsertAgentSpendingLimits(context.uid, context.tenantId, {
        maxPerCall: body.max_per_call,
        sessionBudget: body.session_budget,
        maxDeposit: body.max_deposit,
      })
    )
  } catch (error) {
    next(error)
  }
}
