import { NextFunction, Response } from 'express'
import { AuthenticatedRequest } from '../../../middleware/auth.middleware'
import { ValidationError } from '../../../utils/errors'
import {
  AgentActivityCursor,
  decodeAgentActivityCursor,
  getAgentActivity,
} from '../../../services/agent-activity.service'

const PAYMENT_STATUSES = new Set(['settled', 'pending', 'failed', 'released'])
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

function queryString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new ValidationError(`${name} must be a single string`)
  }
  return value
}

export async function agentActivityHandler(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const context = req.context
    if (!context) {
      res.status(401).json({ error: 'Unauthorized', message: 'Authentication required' })
      return
    }

    const limitValue = queryString(req.query.limit, 'limit')
    let limit = DEFAULT_LIMIT
    if (limitValue !== undefined) {
      if (!/^[1-9]\d*$/.test(limitValue) || Number(limitValue) > MAX_LIMIT) {
        throw new ValidationError(`limit must be an integer between 1 and ${MAX_LIMIT}`)
      }
      limit = Number(limitValue)
    }

    const cursorValue = queryString(req.query.cursor, 'cursor')
    let cursor: AgentActivityCursor | null = null
    if (cursorValue !== undefined) {
      try {
        cursor = decodeAgentActivityCursor(cursorValue)
      } catch {
        throw new ValidationError('cursor must be a valid activity cursor')
      }
    }

    const statusValue = queryString(req.query.status, 'status')
    if (statusValue !== undefined && !PAYMENT_STATUSES.has(statusValue)) {
      throw new ValidationError('status must be one of settled, pending, failed, or released')
    }

    const activity = await getAgentActivity({
      userId: context.uid,
      tenantId: context.tenantId,
      limit,
      cursor,
      status: statusValue ?? null,
    })
    res.status(200).json(activity)
  } catch (error) {
    next(error)
  }
}
