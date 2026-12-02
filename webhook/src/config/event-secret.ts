import { logger } from '../middleware/logger'

/**
 * Require the shared secret the Hasura cron triggers send as
 * `x-hasura-event-secret` on POST /reconciliation/sync-escrows and
 * /reconciliation/prune-retention.
 *
 * This is the only Hasura secret the webhook still needs: it authenticates
 * requests *from* Hasura. The webhook no longer sends GraphQL to Hasura, so it
 * does not need the admin secret (#808).
 *
 * In production a missing secret throws so the service fails at startup
 * instead of serving an endpoint anyone on the internet can call. In
 * non-production a missing secret only warns: the guard in
 * sync-escrows.route.ts stays open (dev mode) so local development works
 * with the secret unset, and local setups that do set it (see
 * webhook/.env.example) are already protected.
 */
export function requireHasuraEventSecret(): void {
  if (process.env.HASURA_EVENT_SECRET) {
    return
  }

  const msg = 'Missing HASURA_EVENT_SECRET'
  if (process.env.NODE_ENV === 'production') {
    throw new Error(msg)
  }
  logger.warn('reconciliation.event_secret_missing', {
    reason: `${msg} — reconciliation endpoint is unauthenticated (non-production)`,
  })
}
