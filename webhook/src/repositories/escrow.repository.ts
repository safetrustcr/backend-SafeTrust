/**
 * @file webhook/src/repositories/escrow.repository.ts
 * @description Escrow repository with atomic freshness-checked operations (Issue #661).
 *
 * Core Ordering & State Invariants:
 * ─────────────────────────────────
 * 1. Why `received_at` is NOT a valid ordering proxy:
 *    `received_at` represents server-side observation arrival time, not on-chain occurrence.
 *    Network congestion, message retries, worker scheduling, and HTTP jitter mean that a snapshot
 *    reflecting an older blockchain state can arrive after a newer one. Using `received_at` as an
 *    ordering proxy results in silent regressions where stale snapshots overwrite newer confirmed
 *    states. The only authoritative ordering token is the ledger sequence number (`ledger_seq`).
 *
 * 2. The Unversioned Snapshot Policy:
 *    When an incoming observation provides no `ledger_seq` (unversioned snapshot):
 *    - It cannot prove state freshness against on-chain history.
 *    - It may ONLY write to unconfirmed pending records (`created`, `pending_funding`).
 *    - It is strictly REJECTED for any confirmed or terminal record (`funded`, `completed`, etc.).
 *    - Nonzero stored balances are never zeroed out by unversioned snapshots.
 *
 * 3. The Four Conflict Cases & Invariant Enforcement:
 *    - Case 1: Incoming newer (incoming_seq > stored_seq or stored is NULL): Write succeeds
 *              if state machine transition and terminal state rules allow.
 *    - Case 2: Incoming older (incoming_seq < stored_seq): Rejected silently; no write, no error.
 *    - Case 3: Duplicate/replay (same seq, same values): Idempotent no-op; no write, no error.
 *    - Case 4: Equal seq, different values: Preserve stored confirmed state; emit conflict log.
 *
 * 4. Terminal State Protection (Absorbing States):
 *    Terminal states (`completed`, `resolved`, `cancelled`) represent legally and financially
 *    final settlement. Once reached, an escrow is permanently closed. Terminal states must
 *    NEVER transition or be overwritten by any subsequent observation regardless of sequence
 *    number or numeric status ranking.
 */

import { query, withTransaction, type Queryable } from '../db/pool'
import { requireTenant, TenantMismatchError } from '../db/tenant'
import {
  evaluateFreshness,
  FreshnessOutcome,
  IncomingEscrowObservation,
  StoredEscrowState,
} from '../lib/escrow-freshness'

function isUndefinedTableError(err: unknown): boolean {
  const code = (err as { code?: string } | null | undefined)?.code
  return code === '42P01' || code === '3F000'
}

/**
 * Return the internal id of the escrow with `contractId` in `tenantId`, or
 * null when there is none. The tenant is part of the WHERE clause, so an
 * escrow of another tenant is never returned.
 */
export async function findEscrowIdByContractId(
  contractId: string,
  tenantId: string,
  db: Queryable = { query }
): Promise<string | null> {
  const result = await db.query<{ id: string }>(
    `SELECT id
     FROM safetrust.trustless_work_escrows
     WHERE contract_id = $1
       AND tenant_id = $2
     LIMIT 1`,
    [contractId, requireTenant(tenantId)]
  )
  return result.rows[0]?.id ?? null
}

export interface InitializedEscrowInput {
  contractId: string
  marker: string
  approver: string
  releaser: string
  resolver: string | null
  escrowType: string
  assetCode: string
  assetIssuer: string | null
  amount: number | string
  escrowMetadata: Record<string, unknown>
}

export interface InitializedEscrowRow {
  id: string
  contractId: string
  status: string
  createdAt: string
  tenantId: string
  amount: number
  marker: string
  approver: string
  releaser: string
  resolver: string | null
  assetCode: string
  assetIssuer: string | null
  escrowMetadata: Record<string, unknown> | null
}

interface InitializedEscrowDbRow {
  id: string
  contract_id: string
  status: string
  created_at: Date | string
  tenant_id: string
  amount: string
  marker: string
  approver: string
  releaser: string
  resolver: string | null
  asset_code: string
  asset_issuer: string | null
  escrow_metadata: Record<string, unknown> | null
}

/**
 * Insert a newly initialized escrow (status `created`, balance 0) for
 * `tenantId`, or return the existing row unchanged when `contractId` is
 * already stored for the same tenant (a retry).
 *
 * `ON CONFLICT … DO UPDATE SET contract_id = EXCLUDED.contract_id` is a no-op
 * write that makes RETURNING yield the existing row. Its `WHERE` clause limits
 * that write to rows of `tenantId`: when the contract belongs to another
 * tenant, PostgreSQL skips the update, RETURNING yields no row, and this
 * function throws `TenantMismatchError` without touching that row.
 */
export async function upsertInitializedEscrow(
  input: InitializedEscrowInput,
  tenantId: string,
  db: Queryable = { query }
): Promise<InitializedEscrowRow> {
  const result = await db.query<InitializedEscrowDbRow>(
    `INSERT INTO safetrust.trustless_work_escrows (
       contract_id, marker, approver, releaser, resolver, escrow_type, status,
       asset_code, asset_issuer, amount, balance, tenant_id, escrow_metadata
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'created', $7, $8, $9, 0, $10, $11::jsonb)
     ON CONFLICT (contract_id) DO UPDATE SET contract_id = EXCLUDED.contract_id
       WHERE safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id
     RETURNING id, contract_id, status, created_at, tenant_id, amount::text AS amount,
               marker, approver, releaser, resolver, asset_code, asset_issuer,
               escrow_metadata`,
    [
      input.contractId,
      input.marker,
      input.approver,
      input.releaser,
      input.resolver,
      input.escrowType,
      input.assetCode,
      input.assetIssuer,
      input.amount,
      requireTenant(tenantId),
      JSON.stringify(input.escrowMetadata),
    ]
  )

  // An insert always returns its row, so no row means the conflict update was
  // skipped because the stored escrow belongs to another tenant.
  const row = result.rows[0]
  if (!row) {
    throw new TenantMismatchError(
      `Escrow ${input.contractId} does not belong to tenant ${tenantId}`
    )
  }

  return {
    id: row.id,
    contractId: row.contract_id,
    status: row.status,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    tenantId: row.tenant_id,
    amount: Number(row.amount),
    marker: row.marker,
    approver: row.approver,
    releaser: row.releaser,
    resolver: row.resolver,
    assetCode: row.asset_code,
    assetIssuer: row.asset_issuer,
    escrowMetadata: row.escrow_metadata,
  }
}

export interface EscrowObservationInput {
  status: string
  balance?: string | number
  amount?: string | number
  ledgerSeq?: bigint | number | string | null
  network?: string | null
}

/**
 * Executes an atomic freshness-checked write on trustless_work_escrows.
 *
 * Implements the atomic transaction pattern:
 * ```sql
 * BEGIN;
 * SELECT ledger_seq, status FROM trustless_work_escrows WHERE id = $1 FOR UPDATE;
 * -- compare in application code
 * UPDATE trustless_work_escrows SET status = $2, balance = $3, ledger_seq = $4 WHERE id = $1;
 * COMMIT;
 * ```
 *
 * Guarantees zero TOCTOU gap by locking the row within the single transaction.
 * Evaluates the four conflict cases, unversioned snapshot rules, terminal state protection,
 * network/contract identity checks, and exact token amount preservation.
 */
interface EscrowTransactionRow {
  id: string
  contract_id: string
  status: string
  balance: string | null
  ledger_seq: bigint | string | null
  network: string | null
}

export async function updateEscrowWithFreshness(
  dbOrId: Queryable | string,
  idOrObservation: string | EscrowObservationInput,
  observationOrClient?: EscrowObservationInput | Queryable
): Promise<FreshnessOutcome> {
  let db: Queryable | null = null
  let idOrContractId: string
  let observation: EscrowObservationInput

  if (typeof dbOrId === 'string') {
    idOrContractId = dbOrId
    observation = idOrObservation as EscrowObservationInput
    db = (observationOrClient as Queryable) ?? null
  } else {
    db = dbOrId
    idOrContractId = idOrObservation as string
    observation = observationOrClient as EscrowObservationInput
  }

  if (!db) {
    return withTransaction((txClient) =>
      updateEscrowWithFreshness(txClient, idOrContractId, observation)
    )
  }

  // Caller owns transaction lifecycle when providing Queryable; updateEscrowWithFreshness preserves savepoint behavior
  const selectSql = `
    SELECT id, contract_id, status, balance::text, ledger_seq, network
    FROM safetrust.trustless_work_escrows
    WHERE id::text = $1 OR contract_id = $1
    FOR UPDATE
  `
  let storedRow: EscrowTransactionRow | null = null
  await db.query('SAVEPOINT sp_select')
  try {
    const res = await db.query<EscrowTransactionRow>(selectSql, [idOrContractId])
    storedRow = res.rows[0] ?? null
    await db.query('RELEASE SAVEPOINT sp_select')
  } catch (err) {
    await db.query('ROLLBACK TO SAVEPOINT sp_select')
    if (!isUndefinedTableError(err)) throw err
    // Fall back to unqualified trustless_work_escrows table if safetrust schema is not configured
    const fallbackSql = `
      SELECT id, contract_id, status, balance::text, ledger_seq, network
      FROM trustless_work_escrows
      WHERE id::text = $1 OR contract_id = $1
      FOR UPDATE
    `
    const res = await db.query<EscrowTransactionRow>(fallbackSql, [idOrContractId])
    storedRow = res.rows[0] ?? null
  }

  const storedState: StoredEscrowState | null = storedRow
    ? {
        id: storedRow.id,
        contractId: storedRow.contract_id,
        status: storedRow.status,
        balance: storedRow.balance ?? '0.0000000',
        ledgerSeq: storedRow.ledger_seq,
        network: storedRow.network,
      }
    : null

  const incoming: IncomingEscrowObservation = {
    contractId: storedState?.contractId ?? idOrContractId,
    status: observation.status,
    balance: observation.balance ?? (storedState?.balance ?? '0.0000000'),
    amount: observation.amount,
    ledgerSeq: observation.ledgerSeq,
    network: observation.network,
  }

  // CodeRabbit review comment: Reject missing-row observations instead of inserting placeholders
  const outcome: FreshnessOutcome = storedRow
    ? evaluateFreshness(storedState, incoming)
    : {
        type: 'REJECT_INVALID_TRANSITION',
        reason: 'Cannot create an escrow row without an existing escrow identity',
      }

  if (outcome.type === 'WRITE' && storedRow) {
    // Update existing row
    const updateSql = `
      UPDATE safetrust.trustless_work_escrows
      SET status = $2, balance = $3::numeric, ledger_seq = $4,
          network = COALESCE(safetrust.trustless_work_escrows.network, $5),
          updated_at = NOW()
      WHERE id::text = $1 OR contract_id = $1
    `
    await db.query('SAVEPOINT sp_update')
    try {
      await db.query(updateSql, [
        idOrContractId,
        outcome.status,
        outcome.balance,
        outcome.ledgerSeq ? outcome.ledgerSeq.toString() : null,
        incoming.network ?? null,
      ])
      await db.query('RELEASE SAVEPOINT sp_update')
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT sp_update')
      if (!isUndefinedTableError(err)) throw err
      const fallbackUpdate = `
        UPDATE trustless_work_escrows
        SET status = $2, balance = $3::numeric, ledger_seq = $4,
            network = COALESCE(trustless_work_escrows.network, $5),
            updated_at = NOW()
        WHERE id::text = $1 OR contract_id = $1
      `
      await db.query(fallbackUpdate, [
        idOrContractId,
        outcome.status,
        outcome.balance,
        outcome.ledgerSeq ? outcome.ledgerSeq.toString() : null,
        incoming.network ?? null,
      ])
    }
  }

  return outcome
}

export const applyEscrowFreshnessUpdate = updateEscrowWithFreshness
