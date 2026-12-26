import { expireHolds } from '../repositories/hold.repository'
import { expireApprovalRequests } from './agent-approval.service'
import { logger } from '../middleware/logger'

export const HOLD_EXPIRY_INTERVAL_MS = 30_000

let timer: NodeJS.Timeout | undefined

/** Periodically expire lapsed holds and agent deposit approvals. */
export function startHoldExpiryJob(intervalMs = HOLD_EXPIRY_INTERVAL_MS): void {
  if (timer) return
  const run = async (): Promise<void> => {
    try {
      const changed = await expireHolds()
      if (changed > 0) logger.info('holds.expired', { count: changed })
    } catch (error) {
      logger.error('holds.expiry_failed', { error })
    }
    // A lapsed approval must stop being usable even if nobody polls it: the
    // deadline is enforced on read as well, this keeps the table honest
    // (issue #943).
    try {
      const expired = await expireApprovalRequests()
      if (expired > 0) logger.info('agent.approvals.expired', { count: expired })
    } catch (error) {
      logger.error('agent.approvals.expiry_failed', { error })
    }
  }
  timer = setInterval(run, intervalMs)
  timer.unref()
}

export function stopHoldExpiryJob(): void {
  if (timer) clearInterval(timer)
  timer = undefined
}
