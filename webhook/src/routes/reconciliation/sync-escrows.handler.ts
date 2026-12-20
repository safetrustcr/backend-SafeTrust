'use strict'

/**
 * @file src/routes/reconciliation/sync-escrows.handler.ts
 * @description POST /reconciliation/sync-escrows — Hasura cron trigger target.
 * Orchestrates escrow synchronization between the DB and the TrustlessWork indexer.
 */

import { Request, Response } from 'express'
import { ok } from '../../utils/response'
import {
  fetchEscrowContractIds,
  listReconciliationTenants,
  syncEscrowsWithIndexer,
  detectStaleEscrows,
  formatReconciliationSummary,
  recordReconciliationRun,
  summarizeReconciliationRun,
  SyncSummary,
  ReconciliationResponse,
} from '../../services/reconciliation.service'
import { logger } from '../../middleware/logger'
import { getPlatformTenantId } from '../../config/tenant'

export interface SyncEscrowsPayload {
  [key: string]: unknown
}

export type SyncEscrowsResult = ReconciliationResponse

export { SyncSummary, ReconciliationResponse }

const STALE_ESCROW_DAYS = 7
/**
 * Handles the POST /reconciliation/sync-escrows trigger from Hasura cron job.
 * Synchronizes database escrow states against the TrustlessWork indexer.
 *
 * The trigger is one platform-wide cron job, but the sync itself runs once
 * per tenant that owns escrow rows (discovered from the escrow table), so
 * escrows owned by non-default tenants such as `hotel_industry` are
 * reconciled too instead of only the platform tenant's.
 *
 * @param req - Express request
 * @param res - Express response
 * @returns JSON summary of the reconciliation sync run
 */
export const syncEscrowsHandler = async (
  req: Request<{}, {}, SyncEscrowsPayload>,
  res: Response
): Promise<Response> => {
  const startTime = Date.now()
  const tenantId = getPlatformTenantId()
  logger.info('reconciliation.sync.started')

  const tenantIds = await listReconciliationTenants()

  const syncTotals: SyncSummary = {
    totalEscrows: 0,
    chunks: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    errors: [],
  }
  const transitionsTotals: NonNullable<SyncSummary['transitions']> = {
    detected: 0,
    applied: 0,
    duplicates: 0,
    failed: 0,
    errors: [],
    failedContractIds: [],
  }
  const staleIds: string[] = []

  for (const tenantId of tenantIds) {
    const runStartedAt = new Date()
    let runRecorded = false
    try {
      const contractIds = await fetchEscrowContractIds(tenantId)
      const sync = await syncEscrowsWithIndexer(contractIds, {
        applyTransitions: true,
        tenantId,
      })
      await recordReconciliationRun(summarizeReconciliationRun(tenantId, runStartedAt, { sync }))
      runRecorded = true
      const stale = await detectStaleEscrows(STALE_ESCROW_DAYS, tenantId)

      syncTotals.totalEscrows += sync.totalEscrows
      syncTotals.chunks += sync.chunks
      syncTotals.updated += sync.updated
      syncTotals.unchanged += sync.unchanged
      syncTotals.skipped += sync.skipped
      syncTotals.errors.push(...sync.errors)
      staleIds.push(...stale)
      if (sync.transitions) {
        transitionsTotals.detected += sync.transitions.detected
        transitionsTotals.applied += sync.transitions.applied
        transitionsTotals.duplicates += sync.transitions.duplicates
        transitionsTotals.failed += sync.transitions.failed
        transitionsTotals.errors.push(...sync.transitions.errors)
        for (const contractId of sync.transitions.failedContractIds) {
          if (!transitionsTotals.failedContractIds.includes(contractId)) {
            transitionsTotals.failedContractIds.push(contractId)
          }
        }
      }
    } catch (error) {
      const message = (error as Error).message ?? String(error)
      logger.error('reconciliation.sync.tenant_failed', { tenantId, error: message })
      if (!runRecorded) {
        await recordReconciliationRun(
          summarizeReconciliationRun(tenantId, runStartedAt, { error })
        )
      }
      syncTotals.errors.push(`tenant ${tenantId}: ${message}`)
    }
  }

  const summary = formatReconciliationSummary(
    syncTotals,
    staleIds,
    Date.now() - startTime,
    undefined,
    transitionsTotals
  )
  const level = summary.errors > 0 ? 'warn' : 'info'
  logger[level]('reconciliation.sync.completed', {
    durationMs: summary.durationMs,
    totalEscrows: summary.totalEscrows,
    chunks: summary.chunks,
    updated: summary.updated,
    unchanged: summary.unchanged,
    skipped: summary.skipped,
    stale: summary.staleCount,
    errors: summary.errors,
    ...(summary.transitions ? { transitions: summary.transitions } : {}),
  })

  return ok(res, summary)
}
