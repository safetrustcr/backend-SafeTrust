import { createSessionApp } from './app'
import { loadSessionConfig } from './config'
import { createLogger } from './logger'
import { createSessionRuntime } from './runtime'

/**
 * Runs the MPP Session service and its close job in one process.
 * Set MPP_SESSION_CLOSE_JOB=false to run the job separately (dist/close-job.js).
 */
async function main(): Promise<void> {
  const logger = createLogger()
  if (!loadSessionConfig().enabled) {
    logger.warn('mpp_session.disabled', { message: 'MPP_SESSION_ENABLED is not true; not starting' })
    return
  }
  const runtime = createSessionRuntime({ logger })
  const trustProxy = process.env.TRUST_PROXY ? Number(process.env.TRUST_PROXY) : undefined
  const app = createSessionApp({ ...runtime, ...(trustProxy !== undefined ? { trustProxy } : {}) })

  await runtime.closer.checkClosingAccount()
  const server = app.listen(runtime.config.port, () => {
    logger.info('mpp_session.listening', { port: runtime.config.port, network: runtime.config.network })
  })

  let timer: NodeJS.Timeout | undefined
  let running = false
  if ((process.env.MPP_SESSION_CLOSE_JOB ?? 'true').toLowerCase() !== 'false') {
    timer = setInterval(() => {
      if (running) return
      running = true
      runtime.closer
        .runOnce()
        .catch((error) => logger.error('mpp_session.close_job_failed', { error }))
        .finally(() => {
          running = false
        })
    }, runtime.config.closeJobIntervalMs)
  }

  const shutdown = (): void => {
    if (timer) clearInterval(timer)
    server.close(() => {
      void runtime.pool.end().finally(() => process.exit(0))
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

main().catch((error) => {
  createLogger().error('mpp_session.start_failed', { error })
  process.exit(1)
})
