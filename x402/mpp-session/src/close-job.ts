import { loadSessionConfig } from './config'
import { createLogger } from './logger'
import { createSessionRuntime } from './runtime'

/**
 * One pass of the close job, for cron or a scheduler. Exits non-zero when a
 * channel could not be closed, so the scheduler surfaces the failure; the next
 * run retries it safely.
 */
async function main(): Promise<void> {
  const logger = createLogger()
  if (!loadSessionConfig().enabled) {
    logger.warn('mpp_session.disabled', { message: 'MPP_SESSION_ENABLED is not true; nothing to close' })
    return
  }
  const runtime = createSessionRuntime({ logger })
  try {
    await runtime.closer.checkClosingAccount()
    const outcomes = await runtime.closer.runOnce()
    logger.info('mpp_session.close_job_done', { outcomes })
    if (outcomes.some((outcome) => outcome.outcome === 'error')) process.exitCode = 1
  } finally {
    await runtime.pool.end()
  }
}

main().catch((error) => {
  createLogger().error('mpp_session.close_job_failed', { error })
  process.exit(1)
})
