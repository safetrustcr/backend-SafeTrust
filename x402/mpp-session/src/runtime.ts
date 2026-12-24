import { Pool } from 'pg'
import { createChainClient, type ChainClient } from './chain'
import { createChannelCloser, type ChannelCloser } from './closer'
import { loadSessionConfig, type SessionConfig } from './config'
import { createDefaultIntentFactory, createSessionGateway, type SessionGateway } from './gateway'
import { createLogger, type Logger } from './logger'
import { createChannelRegistry, type ChannelRegistry } from './registry'
import { withCommitmentCapture } from './store/commitment-capture'
import { createPostgresStore } from './store/postgres-store'
import type { AtomicStore } from './store/types'

export interface SessionRuntime {
  config: SessionConfig
  pool: Pool
  store: AtomicStore
  chain: ChainClient
  registry: ChannelRegistry
  gateway: SessionGateway
  closer: ChannelCloser
  logger: Logger
}

/** Pool from DATABASE_URL, or the standard PG* variables when it is unset. */
export function createPool(env: Record<string, string | undefined> = process.env): Pool {
  const connectionString = env.MPP_SESSION_DATABASE_URL || env.DATABASE_URL
  const max = Number(env.MPP_SESSION_DB_POOL_MAX ?? 10)
  if (!Number.isInteger(max) || max < 2) {
    throw new Error('[mpp-session] MPP_SESSION_DB_POOL_MAX must be at least 2')
  }
  return new Pool({
    ...(connectionString ? { connectionString } : {}),
    max,
    application_name: 'safetrust-mpp-session',
  })
}

export function createSessionRuntime(options: {
  env?: Record<string, string | undefined>
  pool?: Pool
  store?: AtomicStore
  chain?: ChainClient
  logger?: Logger
} = {}): SessionRuntime {
  const config = loadSessionConfig(options.env)
  const logger = options.logger ?? createLogger({ level: (process.env.LOG_LEVEL as 'info' | undefined) ?? 'info' })
  const pool = options.pool ?? createPool(options.env)
  // Any linearizable AtomicStore works here, including the #928 store.
  const store = withCommitmentCapture(options.store ?? createPostgresStore({ pool }))
  const chain = options.chain ?? createChainClient(config)
  const registry = createChannelRegistry({ pool, chain, config })
  const gateway = createSessionGateway({
    config,
    registry,
    logger,
    store,
    intentFactory: createDefaultIntentFactory({ config, store, logger }),
  })
  const closer = createChannelCloser({ config, registry, store, chain, logger })
  return { config, pool, store, chain, registry, gateway, closer, logger }
}
