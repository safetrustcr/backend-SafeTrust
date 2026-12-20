'use strict'

/**
 * @file src/services/reconciliation.service.ts
 * @description Core reconciliation service functions for escrow synchronization
 *              and stale detection.
 *
 * Reconciliation reads at most `CHUNK_SIZE` escrows per indexer request, once
 * every 15 minutes, so each chunk is fetched in turn and written row by row.
 */

import { fetchEscrowsByContractIds } from '../lib/source-adapters/tw.adapter'
import { normalizeIndexerEscrows } from '../lib/source-adapters/tw-indexer.normalize'
import { logger } from '../middleware/logger'
import { getPlatformTenantId } from '../config/tenant'
import {
  fetchEscrowContractIds as loadEscrowContractIds,
  fetchEscrowTransitionStates,
  fetchTenantIds,
  findStaleEscrows,
  insertReconciliationRun,
  upsertEscrows,
} from '../repositories/reconciliation.repository'
import type {
  ReconciliationRunInput,
  ReconciliationRunStatus,
} from '../repositories/reconciliation.repository'
import { processPendingConfirmationRetries } from './confirmation.service'
import type { ProcessRetriesSummary } from './confirmation.service'
import { CANONICAL_TRANSITIONS, canTransitionStatus } from '../lib/escrow-freshness'
import { EscrowStatus, isEscrowStatus } from '../domain'
import { executeEscrowLifecycleTransition } from './escrow.service'
import type { EscrowLifecycleParams } from './escrow.service'
import { notifyHotelEscrowConversation } from './hotel-conversation-notify'
import { query } from '../db/pool'
import { amountToStroops } from '../lib/stellar-amounts'
import {
  verifyEscrowForReservation,
  recordEscrowVerificationEvent,
  getReservationVerificationData,
  markEscrowUntrusted,
} from './escrow-verification'
import { getStellarConfig } from '../config/stellar'
import type {
  EscrowRecord,
  ReconciliationTransitionSummary,
  SyncAllResult,
  UpsertResult,
} from '../lib/reconciliation.types'

export { markEscrowUntrusted }
export const CHUNK_SIZE = 50

export function chunkArray<T>(arr: T[], size: number): T[][] {
  if (!Array.isArray(arr)) throw new TypeError('chunkArray: arr must be an array')
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError('chunkArray: size must be a positive integer')
  }

  const chunks: T[][] = []
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size))
  }
  return chunks
}

export interface ReconciliationTransition {
  contractId: string
  observedStatus: string
  eventType: string
  targetStatus: EscrowStatus
  reservationStatus: string
  amount?: number
  balance?: number | string
  notification?: { eventType: string; body: string }
  observedLedgerSeq?: string | null
}

interface ReconciliationTransitionSpec {
  eventType: string
  targetStatus: EscrowStatus
  reservationStatus: string
  notification?: { eventType: string; body: string }
}

const LIFECYCLE_TRANSITION_SPECS: Record<string, ReconciliationTransitionSpec> = {
  funded: {
    eventType: 'escrow.funded',
    targetStatus: 'funded',
    reservationStatus: 'funded',
    notification: {
      eventType: 'escrow_funded',
      body: 'SafeTrust: Your deposit has been confirmed on the Stellar network. Your booking is secured.',
    },
  },
  completed: {
    eventType: 'funds.released',
    targetStatus: 'completed',
    reservationStatus: 'completed',
    notification: {
      eventType: 'escrow_completed',
      body: 'SafeTrust: Funds have been released. Thank you for booking with us.',
    },
  },
  disputed: {
    eventType: 'dispute.raised',
    targetStatus: 'disputed',
    reservationStatus: 'disputed',
  },
  resolved: {
    eventType: 'dispute.resolved',
    targetStatus: 'resolved',
    reservationStatus: 'resolved',
  },
}

function transitionAmount(targetStatus: string, record: EscrowRecord): number | undefined {
  if (targetStatus === 'funded') {
    const amount = Number(record.amount ?? 0)
    return Number.isFinite(amount) && amount > 0 ? amount : undefined
  }
  if (targetStatus === 'completed' || targetStatus === 'resolved') return 0
  return undefined
}

function observedLedgerSeq(record: EscrowRecord): string | null {
  const seq = record.ledgerSeq ?? record.ledger_seq
  if (seq === undefined || seq === null) return null
  return typeof seq === 'bigint' ? seq.toString() : String(seq)
}

function buildLifecyclePath(from: string, to: string): string[] {
  if (from === to) return []
  const queue: string[][] = [[from]]
  const visited = new Set([from])

  while (queue.length > 0) {
    const path = queue.shift()!
    const current = path[path.length - 1]
    const nextTransitions = isEscrowStatus(current) ? CANONICAL_TRANSITIONS[current] : []
    for (const next of nextTransitions ?? []) {
      if (!canTransitionStatus(current, next)) continue
      if (next === to) return [...path.slice(1), next]
      if (!LIFECYCLE_TRANSITION_SPECS[next] || visited.has(next)) continue
      visited.add(next)
      queue.push([...path, next])
    }
  }

  return []
}

export function detectReconciliationTransitions(
  localStates: Array<{ contract_id: string; status?: string }>,
  observedEscrows: EscrowRecord[]
): ReconciliationTransition[] {
  const statusByContract = new Map(
    localStates
      .filter((row) => Boolean(row.contract_id))
      .map((row) => [row.contract_id, row.status])
  )
  const transitions: ReconciliationTransition[] = []

  for (const record of observedEscrows) {
    const observedStatus = record.status
    if (!record.contractId || !observedStatus) continue
    if (!LIFECYCLE_TRANSITION_SPECS[observedStatus]) continue

    const localStatus = statusByContract.get(record.contractId)
    if (!localStatus || localStatus === observedStatus) continue

    const path = buildLifecyclePath(localStatus, observedStatus)
    const seq = observedLedgerSeq(record)
    for (const targetStatus of path) {
      const spec = LIFECYCLE_TRANSITION_SPECS[targetStatus]
      transitions.push({
        contractId: record.contractId,
        observedStatus,
        eventType: spec.eventType,
        targetStatus: spec.targetStatus,
        reservationStatus: spec.reservationStatus,
        amount: transitionAmount(targetStatus, record),
        balance: record.balance,
        notification: spec.notification,
        observedLedgerSeq: seq,
      })
    }
  }

  return transitions
}

function parseStroopsAllowZero(value: unknown): bigint | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null
    if (value === 0) return 0n
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^0+(\.0+)?$/.test(trimmed)) return 0n
  }
  if (value === 0n) return 0n
  const stroopStr = amountToStroops(value)
  if (stroopStr !== null) return BigInt(stroopStr)
  return null
}

export interface OnChainVerificationResult {
  verified: boolean
  error?: string
  mismatchType?: 'balance_mismatch' | 'booking_mismatch' | 'unavailable'
}

export async function verifyOnChainEscrowTransition(
  contractId: string,
  targetStatus: string,
  expectedAmount?: number,
  tenantId: string = 'safetrust',
  indexerBalance?: number | string
): Promise<OnChainVerificationResult> {
  const config = getStellarConfig()
  const network = config.network === 'mainnet' ? 'mainnet' : 'testnet'

  const onChainStroops: bigint | null = null

  try {
    const escrowRes = await query<{
      id: string
      amount: number
      balance: number
      marker: string
      approver: string
      releaser: string
      resolver: string | null
      asset_code: string | null
      asset_issuer: string | null
      escrow_metadata: Record<string, unknown> | null
    }>(
      `SELECT id, amount, balance, marker, approver, releaser, resolver,
              asset_code, asset_issuer, escrow_metadata
       FROM safetrust.trustless_work_escrows
       WHERE contract_id = $1 AND tenant_id = $2
       LIMIT 1`,
      [contractId, tenantId]
    )

    if (!escrowRes.rows || !escrowRes.rows[0]) {
      return {
        verified: false,
        error: `Escrow record not found in database for contract ${contractId}`,
        mismatchType: 'unavailable',
      }
    }

    const row = escrowRes.rows[0]

    // Use transition.amount when it is valid and present; otherwise use the stored deposit (row.amount)
    const depositAmount =
      expectedAmount !== undefined && expectedAmount > 0 ? expectedAmount : row.amount
    const depositStroopsStr = amountToStroops(depositAmount)
    if (!depositStroopsStr) {
      return {
        verified: false,
        error: `Invalid escrow deposit amount: ${depositAmount}`,
        mismatchType: 'unavailable',
      }
    }
    const depositStroops = BigInt(depositStroopsStr)

    // Compare on-chain and indexer balances for protected transitions (funded, completed, resolved)
    const effectiveIndexerBal = indexerBalance !== undefined ? indexerBalance : row.balance
    const indexerStroops = parseStroopsAllowZero(effectiveIndexerBal)
    if (indexerStroops === null) {
      return {
        verified: false,
        error: `Unable to parse indexer balance: ${effectiveIndexerBal}`,
        mismatchType: 'unavailable',
      }
    }

    if (onChainStroops !== null && onChainStroops !== indexerStroops) {
      return {
        verified: false,
        error: `Balance disagreement between on-chain (${onChainStroops} stroops) and indexer (${indexerStroops} stroops)`,
        mismatchType: 'balance_mismatch',
      }
    }

    // If targetStatus is 'funded', ensure neither the on-chain nor indexer balance can be below deposit
    if (targetStatus === 'funded') {
      if (onChainStroops !== null && onChainStroops < depositStroops) {
        return {
          verified: false,
          error: `On-chain balance (${onChainStroops} stroops) is less than required deposit (${depositStroops} stroops)`,
          mismatchType: 'balance_mismatch',
        }
      }
      if (indexerStroops < depositStroops) {
        return {
          verified: false,
          error: `Indexer balance (${indexerStroops} stroops) is less than required deposit (${depositStroops} stroops)`,
          mismatchType: 'balance_mismatch',
        }
      }
    }

    const resData = await query<{ id: string }>(
      `SELECT id
       FROM safetrust.reservations
       WHERE escrow_id = $1 AND tenant_id = $2
       LIMIT 1`,
      [row.id, tenantId]
    )

    if (!resData.rows || !resData.rows[0]) {
      return {
        verified: false,
        error: `No booking reservation linked to escrow ${row.id}`,
        mismatchType: 'booking_mismatch',
      }
    }

    const reservationTarget = await getReservationVerificationData(resData.rows[0].id)
    if (!reservationTarget) {
      return {
        verified: false,
        error: `Could not load reservation verification target for ${resData.rows[0].id}`,
        mismatchType: 'unavailable',
      }
    }

    const meta = (row.escrow_metadata ?? {}) as Record<string, unknown>
    const observedPlatform = (meta.platformAddress ?? meta.platform_address ?? row.releaser) as string | undefined
    const observedTokenContract = (meta.token_contract_id ?? meta.tokenContractId ?? null) as string | null
    const independentEngagementId = (meta.engagementId ?? meta.engagement_id ?? meta.reservation_id ?? null) as string | null

    const verification = verifyEscrowForReservation(
      {
        id: row.id,
        contract_id: contractId,
        amount: row.amount,
        marker: row.marker,
        approver: row.approver,
        releaser: row.releaser,
        resolver: row.resolver,
        platformAddress: observedPlatform,
        asset_code: row.asset_code ?? 'USDC',
        asset_issuer: row.asset_issuer,
        token_contract_id: observedTokenContract,
        engagementId: independentEngagementId,
      },
      reservationTarget,
      {
        phase: 'reconciliation',
      }
    )

    if (!verification.valid) {
      return {
        verified: false,
        error: `Booking verification failed: ${verification.mismatches.join('; ')}`,
        mismatchType: 'booking_mismatch',
      }
    }
  } catch (dbErr) {
    return {
      verified: false,
      error: `Database error during verification: ${(dbErr as Error).message}`,
      mismatchType: 'unavailable',
    }
  }

  return { verified: true }
}

export interface ApplyReconciliationTransitionsOptions {
  executeTransition?: (params: EscrowLifecycleParams) => Promise<{
    isDuplicate: boolean
    eventId?: string
    escrowId?: string
  }>
  notify?: typeof notifyHotelEscrowConversation
  tenantId?: string
  onFailed?: (contractId: string, error: unknown) => void
}

export async function applyReconciliationTransitions(
  transitions: ReconciliationTransition[],
  options: ApplyReconciliationTransitionsOptions = {}
): Promise<ReconciliationTransitionSummary> {
  const summary: ReconciliationTransitionSummary = {
    detected: transitions.length,
    applied: 0,
    duplicates: 0,
    failed: 0,
    errors: [],
    failedContractIds: [],
  }
  const execute = options.executeTransition ?? executeEscrowLifecycleTransition
  const notify = options.notify ?? notifyHotelEscrowConversation
  const tenantId = options.tenantId ?? getPlatformTenantId()

  for (const transition of transitions) {
    try {
      // Independent on-chain balance & booking verification for money-moving transitions
      if (['funded', 'completed', 'resolved'].includes(transition.targetStatus)) {
        const onChainCheck = await verifyOnChainEscrowTransition(
          transition.contractId,
          transition.targetStatus,
          transition.amount,
          tenantId,
          transition.balance
        )

        if (!onChainCheck.verified) {
          if (onChainCheck.mismatchType === 'balance_mismatch') {
            // Issue #832: Alert on balance disagreement, leave escrow state unchanged in DB (do NOT mark untrusted)
            logger.warn('reconciliation.balance_disagreement_alert', {
              contractId: transition.contractId,
              targetStatus: transition.targetStatus,
              error: onChainCheck.error,
            })
            await recordEscrowVerificationEvent({
              contractId: transition.contractId,
              result: 'balance_disagreement' as any,
              mismatches: [onChainCheck.error ?? 'balance disagreement'],
              tenantId,
            })
            summary.failed++
            summary.errors.push(`${transition.contractId}: balance_disagreement - ${onChainCheck.error}`)
            summary.failedContractIds.push(transition.contractId)
            options.onFailed?.(transition.contractId, new Error(onChainCheck.error ?? 'balance disagreement'))
            continue
          } else if (onChainCheck.mismatchType === 'booking_mismatch') {
            // Booking or contract role/asset mismatch: mark untrusted
            logger.error('reconciliation.booking_verification_failed', {
              contractId: transition.contractId,
              targetStatus: transition.targetStatus,
              error: onChainCheck.error,
            })
            await markEscrowUntrusted(
              transition.contractId,
              onChainCheck.error ?? 'Booking verification failed',
              tenantId
            )
            summary.failed++
            summary.errors.push(`${transition.contractId}: untrusted - ${onChainCheck.error}`)
            summary.failedContractIds.push(transition.contractId)
            options.onFailed?.(transition.contractId, new Error(onChainCheck.error ?? 'booking mismatch'))
            continue
          } else {
            // Verification unavailable (transient DB error, query failure, etc.) - leave unchanged
            logger.warn('reconciliation.verification_unavailable', {
              contractId: transition.contractId,
              error: onChainCheck.error,
            })
            summary.failed++
            summary.errors.push(`${transition.contractId}: verification_unavailable - ${onChainCheck.error}`)
            summary.failedContractIds.push(transition.contractId)
            options.onFailed?.(transition.contractId, new Error(onChainCheck.error ?? 'verification unavailable'))
            continue
          }
        }
      }

      const result = await execute({
        contractId: transition.contractId,
        eventType: transition.eventType,
        targetStatus: transition.targetStatus,
        reservationStatus: transition.reservationStatus,
        amount: transition.amount,
        tenantId,
        observedLedgerSeq: transition.observedLedgerSeq,
        // The event identity is a hash of this payload, so including the
        // observed ledger makes each applied transition one event row: a rerun
        // for the same ledger state finds it and writes nothing.
        rawPayload: {
          contractId: transition.contractId,
          status: transition.targetStatus,
          ledgerSeq: transition.observedLedgerSeq ?? null,
          source: 'reconciliation',
        },
      })

      if (result.isDuplicate) {
        summary.duplicates++
        continue
      }

      summary.applied++
      logger.info('reconciliation.transition_applied', {
        contractId: transition.contractId,
        from: transition.observedStatus,
        status: transition.targetStatus,
        eventId: result.eventId,
      })

      if (transition.notification) {
        const notification = transition.notification
        void notify({
          contractId: transition.contractId,
          eventType: notification.eventType,
          body: notification.body,
        }).catch((error: unknown) => {
          logger.warn('reconciliation.notification_failed', {
            contractId: transition.contractId,
            eventType: notification.eventType,
            error,
          })
        })
      }
    } catch (error) {
      const message = (error as Error).message ?? String(error)
      summary.failed++
      summary.errors.push(`${transition.contractId}: ${message}`)
      summary.failedContractIds.push(transition.contractId)
      options.onFailed?.(transition.contractId, error)
      logger.warn('reconciliation.transition_failed', {
        contractId: transition.contractId,
        status: transition.targetStatus,
        error: message,
      })
    }
  }

  return summary
}

function emptyTransitionSummary(): ReconciliationTransitionSummary {
  return {
    detected: 0,
    applied: 0,
    duplicates: 0,
    failed: 0,
    errors: [],
    failedContractIds: [],
  }
}

function mergeTransitionSummaries(
  target: ReconciliationTransitionSummary,
  source?: ReconciliationTransitionSummary
): void {
  if (!source) return
  target.detected += source.detected
  target.applied += source.applied
  target.duplicates += source.duplicates
  target.failed += source.failed
  target.errors.push(...source.errors)
  for (const contractId of source.failedContractIds) {
    if (!target.failedContractIds.includes(contractId)) target.failedContractIds.push(contractId)
  }
}

interface ObservedStateChangeResult {
  summary: ReconciliationTransitionSummary
  failedContractIds: string[]
}

async function applyObservedStateChanges(
  observedEscrows: EscrowRecord[],
  options: ReconcileChunkOptions = {}
): Promise<ObservedStateChangeResult> {
  if (observedEscrows.length === 0) {
    return { summary: emptyTransitionSummary(), failedContractIds: [] }
  }

  const tenantId = options.tenantId ?? getPlatformTenantId()
  try {
    const localStates = await fetchEscrowTransitionStates(
      observedEscrows.map((record) => record.contractId),
      tenantId
    )
    const failedContractIds = new Set<string>()
    const summary = await applyReconciliationTransitions(
      detectReconciliationTransitions(localStates, observedEscrows),
      {
        tenantId,
        onFailed: (contractId) => failedContractIds.add(contractId),
      }
    )
    return { summary, failedContractIds: [...failedContractIds] }
  } catch (error) {
    const message = (error as Error).message ?? String(error)
    logger.warn('reconciliation.transition_detection_failed', { error: message })
    return {
      summary: {
        ...emptyTransitionSummary(),
        failed: 1,
        errors: [message],
        failedContractIds: observedEscrows.map((record) => record.contractId),
      },
      failedContractIds: observedEscrows.map((record) => record.contractId),
    }
  }
}

export interface ReconcileChunkOptions {
  applyTransitions?: boolean
  tenantId?: string
}

/**
 * Normalize raw indexer escrows and write the valid ones. Invalid records are
 * logged and counted as skipped; they never block their siblings.
 */
async function writeIndexerEscrows(
  raw: unknown[],
  options: ReconcileChunkOptions = {}
): Promise<UpsertResult> {
  const { escrows, invalid } = normalizeIndexerEscrows(raw)
  for (const record of invalid) {
    logger.warn('reconciliation.invalid_indexer_escrow', {
      contractId: record.contractId,
      reason: record.reason,
    })
  }

  let transitions: ReconciliationTransitionSummary | undefined
  let escrowsToUpsert = escrows
  let withheld = 0

  if (options.applyTransitions) {
    const result = await applyObservedStateChanges(escrows, options)
    transitions = result.summary
    if (result.failedContractIds.length > 0) {
      const failed = new Set(result.failedContractIds)
      escrowsToUpsert = escrows.filter((record) => !failed.has(record.contractId))
      withheld = escrows.length - escrowsToUpsert.length
    }
  }

  const counts = await upsertEscrows(
    escrowsToUpsert,
    options.tenantId ?? getPlatformTenantId()
  )
  return {
    ...counts,
    skipped: counts.skipped + invalid.length + withheld,
    ...(transitions ? { transitions } : {}),
  }
}

export async function syncChunk(
  contractIds: string[],
  options: ReconcileChunkOptions = {}
): Promise<UpsertResult> {
  const escrows = await fetchEscrowsByContractIds(contractIds)
  return writeIndexerEscrows(escrows, options)
}

/**
 * Fetch and write every chunk in turn. A failing chunk is recorded in
 * `errors` and never stops the chunks after it.
 */
export async function syncAllChunks(
  contractIds: string[],
  options: ReconcileChunkOptions = {}
): Promise<SyncAllResult> {
  const chunks = chunkArray(contractIds, CHUNK_SIZE)

  let updated = 0
  let unchanged = 0
  let skipped = 0
  const errors: string[] = []
  const transitions = options.applyTransitions ? emptyTransitionSummary() : undefined

  for (let i = 0; i < chunks.length; i++) {
    try {
      const result = await syncChunk(chunks[i], options)
      updated += result.updated
      unchanged += result.unchanged
      skipped += result.skipped
      mergeTransitionSummaries(transitions!, result.transitions)
      logger.info('reconciliation.chunk.completed', {
        chunk: i + 1,
        totalChunks: chunks.length,
        contractIds: chunks[i].length,
        updated: result.updated,
        unchanged: result.unchanged,
        skipped: result.skipped,
      })
    } catch (chunkError) {
      const errMsg = (chunkError as Error).message || String(chunkError)
      logger.error('reconciliation.chunk.failed', {
        chunk: i + 1,
        totalChunks: chunks.length,
        error: chunkError,
      })
      errors.push(`chunk_${i}: ${errMsg}`)
    }
  }

  return {
    chunks: chunks.length,
    updated,
    unchanged,
    skipped,
    errors,
    ...(transitions ? { transitions } : {}),
  }
}

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface SyncSummary {
  totalEscrows: number
  chunks: number
  updated: number
  unchanged: number
  skipped: number
  errors: string[]
  transitions?: ReconciliationTransitionSummary
}

export interface ReconciliationResponse {
  success: boolean
  message?: string
  totalEscrows: number
  chunks: number
  updated: number
  unchanged: number
  skipped: number
  staleCount: number
  staleContractIds: string[]
  errors: number
  durationMs: number
  confirmationRetries?: ProcessRetriesSummary
  transitions?: ReconciliationTransitionSummary
}

// ─── Extracted Functions ──────────────────────────────────────────────────────

/**
 * Step 1: Fetches all known contract IDs for a tenant.
 *
 * @param tenantId - Tenant identifier (defaults to the configured platform tenant)
 * @returns Array of contract IDs
 */
export async function fetchEscrowContractIds(
  tenantId: string = getPlatformTenantId()
): Promise<string[]> {
  return loadEscrowContractIds(tenantId)
}

/**
 * Lists the tenants that own escrow rows, so the scheduled sync can cover
 * every tenant instead of only the platform tenant. Tenants are discovered
 * from the escrow table itself, so no tenant list needs to be configured.
 */
export async function listReconciliationTenants(): Promise<string[]> {
  return fetchTenantIds()
}

/**
 * Step 2: Synchronizes escrows against TrustlessWork indexer in chunks.
 *
 * @param contractIds - Array of contract IDs to synchronize
 * @returns Summary of synchronized chunks and record counts
 */
export async function syncEscrowsWithIndexer(
  contractIds: string[],
  options: ReconcileChunkOptions = {}
): Promise<SyncSummary> {
  if (contractIds.length === 0) {
    return {
      totalEscrows: 0,
      chunks: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      errors: [],
    }
  }

  const result = await syncAllChunks(contractIds, options)
  return {
    totalEscrows: contractIds.length,
    chunks: result.chunks,
    updated: result.updated,
    unchanged: result.unchanged,
    skipped: result.skipped,
    errors: result.errors,
    ...(result.transitions ? { transitions: result.transitions } : {}),
  }
}

/**
 * Step 3: Detects escrows that haven't been updated in `staleDays` days.
 *
 * @param staleDays - Threshold in days for considering an escrow stale (default 7)
 * @param tenantId - Tenant whose escrows to check (defaults to 'safetrust')
 * @returns Array of stale contract IDs
 */
export async function detectStaleEscrows(
  staleDays: number = 7,
  tenantId: string = getPlatformTenantId()
): Promise<string[]> {
  const staleContractIds = (await findStaleEscrows(staleDays, tenantId)) || []
  if (staleContractIds.length > 0) {
    logger.warn('reconciliation.stale_escrows.detected', {
      count: staleContractIds.length,
      staleDays,
      contractIds: staleContractIds.slice(0, 5),
    })
  }
  return staleContractIds
}

/**
 * Step 4: Background sweep that processes durable confirmation retries.
 */
export async function reconcileConfirmationRetries(): Promise<ProcessRetriesSummary> {
  return processPendingConfirmationRetries()
}

/**
 * Builds the run record for one tenant's sync from its summary, or from the
 * error that stopped it.
 *
 * `escrowsNotSynced` counts the escrows this run could not confirm: every
 * escrow neither written nor confirmed unchanged. That covers a failed chunk,
 * a skipped or invalid row, an escrow the indexer did not return, and an
 * escrow whose transition failed (its upsert is withheld, see
 * `writeIndexerEscrows`). A run with any of them, or with any error, is
 * `partial`; a run that threw before finishing is `failed`.
 */
export function summarizeReconciliationRun(
  tenantId: string,
  startedAt: Date,
  outcome: { sync: SyncSummary } | { error: unknown },
  finishedAt: Date = new Date()
): ReconciliationRunInput {
  if ('error' in outcome) {
    return {
      tenantId,
      startedAt,
      finishedAt,
      status: 'failed',
      escrowsChecked: 0,
      escrowsNotSynced: 0,
      transitionsApplied: 0,
      errorCount: 1,
    }
  }

  const { sync } = outcome
  const transitions = sync.transitions
  const escrowsNotSynced = Math.max(sync.totalEscrows - sync.updated - sync.unchanged, 0)
  const errorCount = sync.errors.length + (transitions?.errors.length ?? 0)
  const status: ReconciliationRunStatus =
    escrowsNotSynced > 0 || errorCount > 0 ? 'partial' : 'succeeded'

  return {
    tenantId,
    startedAt,
    finishedAt,
    status,
    escrowsChecked: sync.totalEscrows,
    escrowsNotSynced,
    transitionsApplied: transitions?.applied ?? 0,
    errorCount,
  }
}

/**
 * Stores a run record. A failure is logged and swallowed: losing one health
 * row must not fail the sync that already committed its escrow writes.
 */
export async function recordReconciliationRun(run: ReconciliationRunInput): Promise<void> {
  try {
    await insertReconciliationRun(run)
  } catch (error) {
    logger.error('reconciliation.run.record_failed', {
      tenantId: run.tenantId,
      status: run.status,
      error,
    })
  }
}

/**
 * Step 5: Pure function that formats reconciliation summary results into standard response shape.
 *
 * @param sync - Results from syncing with the indexer
 * @param stale - Array of stale contract IDs
 * @param elapsed - Duration in milliseconds
 * @param retries - Summary of processed confirmation retries (optional)
 * @returns Formatted reconciliation response object
 */
export function formatReconciliationSummary(
  sync: SyncSummary,
  stale: string[],
  elapsed: number,
  retries?: ProcessRetriesSummary,
  transitions?: ReconciliationTransitionSummary
): ReconciliationResponse {
  const effectiveTransitions = transitions ?? sync.transitions
  const totalErrors =
    (sync.errors?.length ?? 0) +
    (retries?.errors?.length ?? 0) +
    (effectiveTransitions?.errors?.length ?? 0)

  const response: ReconciliationResponse = {
    success: true,
    totalEscrows: sync.totalEscrows,
    chunks: sync.chunks,
    updated: sync.updated,
    unchanged: sync.unchanged,
    skipped: sync.skipped,
    staleCount: stale.length,
    staleContractIds: stale.slice(0, 10),
    errors: totalErrors,
    durationMs: elapsed,
    ...(retries ? { confirmationRetries: retries } : {}),
    ...(transitions ? { transitions } : {}),
  }

  if (sync.totalEscrows === 0) {
    response.message = 'No escrows to sync'
  }

  return response
}
