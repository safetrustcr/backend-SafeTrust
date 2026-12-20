import db from '../db/pool'
import { CANONICAL_TRANSITIONS, balancesEqual } from '../lib/escrow-freshness'
import { getPlatformTenantId } from '../config/tenant'
import { logger } from '../middleware/logger'
import type { EscrowRecord, UpsertResult } from '../lib/reconciliation.types'

const SQL_TRANSITION_RULES = Object.entries(CANONICAL_TRANSITIONS)
  .filter(([, targets]) => targets.length > 0)
  .map(
    ([from, targets]) =>
      `(safetrust.trustless_work_escrows.status = '${from}' AND EXCLUDED.status IN (${targets
        .map((target) => `'${target}'`)
        .join(', ')}))`
  )
  .join(' OR\n        ')

// Unversioned snapshot (no ledger_seq). Admission matches evaluateFreshness
// (lib/escrow-freshness.ts): a snapshot with a confirmed status may not CREATE a
// row, but when the row exists it always reaches ON CONFLICT, where the stored
// status (created / pending_funding only), transition, network and balance
// guards decide. Filtering on the incoming status alone would drop a `funded`
// snapshot for a stored `created` escrow before those guards ran.
const UPSERT_ESCROW_SQL = `
  INSERT INTO safetrust.trustless_work_escrows (
    contract_id,
    status,
    amount,
    balance,
    marker,
    approver,
    releaser,
    escrow_type,
    ledger_seq,
    network,
    updated_at,
    tenant_id
  )
  -- Explicit parameter types: $1 and $2 are used both as values and in
  -- comparisons, and without casts Postgres deduces conflicting types for them
  -- ("inconsistent types deduced for parameter") and rejects every row.
  SELECT $1::text, $2::text, $3::numeric, $4::numeric, $5::text, $6::text, $7::text,
         $8::text, NULL, $9::text, NOW(), $10::text
  WHERE $2::text IN ('created', 'pending_funding')
     OR EXISTS (
       SELECT 1 FROM safetrust.trustless_work_escrows existing
        WHERE existing.contract_id = $1::text
          AND existing.tenant_id = $10::text
     )
  ON CONFLICT (contract_id)
  DO UPDATE SET
    status     = EXCLUDED.status,
    amount     = EXCLUDED.amount,
    balance    = CASE
      WHEN safetrust.trustless_work_escrows.balance > 0 AND EXCLUDED.balance = 0
        THEN safetrust.trustless_work_escrows.balance
      ELSE EXCLUDED.balance
    END,
    marker     = COALESCE(NULLIF(EXCLUDED.marker, ''), safetrust.trustless_work_escrows.marker),
    approver   = COALESCE(NULLIF(EXCLUDED.approver, ''), safetrust.trustless_work_escrows.approver),
    releaser   = COALESCE(NULLIF(EXCLUDED.releaser, ''), safetrust.trustless_work_escrows.releaser),
    network    = COALESCE(NULLIF(TRIM(safetrust.trustless_work_escrows.network), ''), NULLIF(TRIM(EXCLUDED.network), '')),
    updated_at = NOW()
  WHERE (
    safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id
    AND
    safetrust.trustless_work_escrows.status IN ('created', 'pending_funding')
    AND (
      safetrust.trustless_work_escrows.status = EXCLUDED.status
      OR (${SQL_TRANSITION_RULES})
    )
    AND (
      safetrust.trustless_work_escrows.network IS NULL
      OR NULLIF(TRIM(safetrust.trustless_work_escrows.network), '') IS NULL
      OR EXCLUDED.network IS NULL
      OR NULLIF(TRIM(EXCLUDED.network), '') IS NULL
      OR LOWER(REGEXP_REPLACE(safetrust.trustless_work_escrows.network, '^stellar:', '', 'i')) =
         LOWER(REGEXP_REPLACE(EXCLUDED.network, '^stellar:', '', 'i'))
    )
    AND (
    safetrust.trustless_work_escrows.status,
    safetrust.trustless_work_escrows.amount,
    safetrust.trustless_work_escrows.balance,
    safetrust.trustless_work_escrows.marker,
    safetrust.trustless_work_escrows.approver,
    safetrust.trustless_work_escrows.releaser
  ) IS DISTINCT FROM (
    EXCLUDED.status,
    EXCLUDED.amount,
    EXCLUDED.balance,
    COALESCE(NULLIF(EXCLUDED.marker, ''), safetrust.trustless_work_escrows.marker),
    COALESCE(NULLIF(EXCLUDED.approver, ''), safetrust.trustless_work_escrows.approver),
    COALESCE(NULLIF(EXCLUDED.releaser, ''), safetrust.trustless_work_escrows.releaser)
    )
  )
  RETURNING contract_id, (xmax = 0) AS inserted
`

const UPSERT_ESCROW_WITH_SEQ_SQL = `
  INSERT INTO safetrust.trustless_work_escrows (
    contract_id,
    status,
    amount,
    balance,
    marker,
    approver,
    releaser,
    escrow_type,
    ledger_seq,
    network,
    updated_at,
    tenant_id
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11)
  ON CONFLICT (contract_id)
  DO UPDATE SET
    status     = EXCLUDED.status,
    amount     = EXCLUDED.amount,
    balance    = EXCLUDED.balance,
    marker     = COALESCE(NULLIF(EXCLUDED.marker, ''), safetrust.trustless_work_escrows.marker),
    approver   = COALESCE(NULLIF(EXCLUDED.approver, ''), safetrust.trustless_work_escrows.approver),
    releaser   = COALESCE(NULLIF(EXCLUDED.releaser, ''), safetrust.trustless_work_escrows.releaser),
    ledger_seq = EXCLUDED.ledger_seq,
    network    = COALESCE(NULLIF(TRIM(safetrust.trustless_work_escrows.network), ''), NULLIF(TRIM(EXCLUDED.network), '')),
    updated_at = NOW()
  WHERE (
    safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id
    AND
    (
      safetrust.trustless_work_escrows.status NOT IN ('completed', 'resolved', 'cancelled')
      OR (
        EXCLUDED.ledger_seq = safetrust.trustless_work_escrows.ledger_seq
        AND safetrust.trustless_work_escrows.status = EXCLUDED.status
        AND safetrust.trustless_work_escrows.balance = EXCLUDED.balance
      )
    )
    AND (
      safetrust.trustless_work_escrows.ledger_seq IS NULL
      OR EXCLUDED.ledger_seq > safetrust.trustless_work_escrows.ledger_seq
      OR (
        EXCLUDED.ledger_seq = safetrust.trustless_work_escrows.ledger_seq
        AND safetrust.trustless_work_escrows.status = EXCLUDED.status
        AND safetrust.trustless_work_escrows.balance = EXCLUDED.balance
      )
    )
    AND (
      safetrust.trustless_work_escrows.status = EXCLUDED.status
      OR (${SQL_TRANSITION_RULES})
    )
    AND (
      safetrust.trustless_work_escrows.network IS NULL
      OR NULLIF(TRIM(safetrust.trustless_work_escrows.network), '') IS NULL
      OR EXCLUDED.network IS NULL
      OR NULLIF(TRIM(EXCLUDED.network), '') IS NULL
      OR LOWER(REGEXP_REPLACE(safetrust.trustless_work_escrows.network, '^stellar:', '', 'i')) =
         LOWER(REGEXP_REPLACE(EXCLUDED.network, '^stellar:', '', 'i'))
    )
    AND (
      safetrust.trustless_work_escrows.ledger_seq,
      safetrust.trustless_work_escrows.status,
      safetrust.trustless_work_escrows.amount,
      safetrust.trustless_work_escrows.balance,
      safetrust.trustless_work_escrows.marker,
      safetrust.trustless_work_escrows.approver,
      safetrust.trustless_work_escrows.releaser
    ) IS DISTINCT FROM (
      EXCLUDED.ledger_seq,
      EXCLUDED.status,
      EXCLUDED.amount,
      EXCLUDED.balance,
      COALESCE(NULLIF(EXCLUDED.marker, ''), safetrust.trustless_work_escrows.marker),
      COALESCE(NULLIF(EXCLUDED.approver, ''), safetrust.trustless_work_escrows.approver),
      COALESCE(NULLIF(EXCLUDED.releaser, ''), safetrust.trustless_work_escrows.releaser)
    )
  )
  RETURNING contract_id, (xmax = 0) AS inserted
`
export async function fetchEscrowContractIds(
  tenantId: string = getPlatformTenantId()
): Promise<string[]> {
  const { rows } = await db.query<{ contract_id: string }>(
    `SELECT contract_id
       FROM safetrust.trustless_work_escrows
      WHERE tenant_id = $1`,
    [tenantId]
  )
  return rows.map((row) => row.contract_id)
}

/**
 * Lists every tenant that owns escrow rows, so the scheduled sync can cover
 * tenants other than the platform tenant. Tenants are discovered from the
 * escrow table itself, so no tenant list needs to be configured anywhere.
 */
export async function fetchTenantIds(): Promise<string[]> {
  const { rows } = await db.query<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id
       FROM safetrust.trustless_work_escrows
      WHERE tenant_id IS NOT NULL
      ORDER BY tenant_id`
  )
  return rows.map((row) => row.tenant_id)
}

export interface ReconciliationTransitionStateRow {
  contract_id: string
  id: string
  status: string
  balance: string | null
}

export async function fetchEscrowTransitionStates(
  contractIds: string[],
  tenantId: string = getPlatformTenantId()
): Promise<ReconciliationTransitionStateRow[]> {
  if (contractIds.length === 0) return []
  const result = await db.query<ReconciliationTransitionStateRow>(
    `SELECT contract_id, id::text AS id, status, balance::text AS balance
       FROM safetrust.trustless_work_escrows
      WHERE tenant_id = $1
        AND contract_id = ANY($2::text[])`,
    [tenantId, contractIds]
  )
  return result?.rows ?? []
}

export async function upsertEscrows(
  escrows: EscrowRecord[],
  tenantId: string = getPlatformTenantId()
): Promise<UpsertResult> {
  let updated = 0
  let unchanged = 0
  let skipped = 0

  for (const escrow of escrows) {
    if (!escrow?.contractId) {
      logger.warn('reconciliation.escrow.skipped', {
        reason: 'missing_contract_id',
        escrow,
      })
      skipped++
      continue
    }

    try {
      const seq = escrow.ledgerSeq ?? escrow.ledger_seq
      const params = [
        escrow.contractId,
        escrow.status ?? 'created',
        escrow.amount ?? 0,
        escrow.balance ?? 0,
        escrow.roles?.marker ?? '',
        escrow.roles?.approver ?? '',
        escrow.roles?.releaser ?? '',
        escrow.escrowType ?? 'single_release',
      ]
      const result =
        seq !== undefined && seq !== null
          ? await db.query<{ contract_id: string }>(UPSERT_ESCROW_WITH_SEQ_SQL, [
              ...params,
              typeof seq === 'bigint' ? seq.toString() : seq,
              escrow.network ?? null,
              tenantId,
            ])
          : await db.query<{ contract_id: string }>(UPSERT_ESCROW_SQL, [
              ...params,
              escrow.network ?? null,
              tenantId,
            ])

      if (result.rows.length > 0) {
        updated++
      } else {
        if (seq !== undefined && seq !== null) {
          const { rows: storedRows } = await db.query<{
            ledger_seq: string | null
            status: string
            balance: string | null
          }>(
            `SELECT ledger_seq::text, status, balance::text
               FROM safetrust.trustless_work_escrows
              WHERE contract_id = $1 AND tenant_id = $2`,
            [escrow.contractId, tenantId]
          )
          const stored = storedRows[0]
          if (
            stored?.ledger_seq !== null &&
            stored?.ledger_seq !== undefined &&
            BigInt(stored.ledger_seq) === BigInt(seq) &&
            (stored.status !== (escrow.status ?? 'created') ||
              !balancesEqual(stored.balance, escrow.balance))
          ) {
            logger.warn('reconciliation.escrow.equal_sequence_conflict', {
              contractId: escrow.contractId,
              sequence: String(seq),
            })
          }
        }
        unchanged++
      }
    } catch (rowError) {
      logger.error('reconciliation.escrow.upsert_failed', {
        contractId: escrow.contractId,
        error: rowError,
      })
      skipped++
    }
  }

  return { updated, unchanged, skipped }
}

export async function findStaleEscrows(
  staleDays = 7,
  tenantId: string = getPlatformTenantId()
): Promise<string[]> {
  if (!Number.isFinite(staleDays) || staleDays < 1) {
    throw new RangeError('findStaleEscrows: staleDays must be a positive number')
  }

  const { rows } = await db.query<{ contract_id: string }>(
    `SELECT contract_id
       FROM safetrust.trustless_work_escrows
      WHERE tenant_id = $2
        AND status NOT IN ('completed', 'resolved', 'cancelled')
        AND updated_at < NOW() - ($2 * INTERVAL '1 day')
      ORDER BY updated_at ASC`,
    [staleDays, tenantId]
  )

  return rows.map((r) => r.contract_id)
}

export type ReconciliationRunStatus = 'succeeded' | 'partial' | 'failed'

export interface ReconciliationRunInput {
  tenantId: string
  startedAt: Date
  finishedAt: Date
  status: ReconciliationRunStatus
  escrowsChecked: number
  escrowsNotSynced: number
  transitionsApplied: number
  errorCount: number
}

/**
 * Records one reconciliation run for one tenant. `get_sync_health_summary`
 * reads these rows to report the last run, the lag since the last success and
 * the escrows the run could not confirm.
 */
export async function insertReconciliationRun(run: ReconciliationRunInput): Promise<void> {
  await db.query(
    `INSERT INTO safetrust.reconciliation_runs (
       tenant_id, started_at, finished_at, status,
       escrows_checked, escrows_not_synced, transitions_applied, error_count
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      run.tenantId,
      run.startedAt,
      run.finishedAt,
      run.status,
      run.escrowsChecked,
      run.escrowsNotSynced,
      run.transitionsApplied,
      run.errorCount,
    ]
  )
}
