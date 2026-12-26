'use strict'

/**
 * Agent deposit approvals (issue #943).
 *
 * The agent may pay its own fees, but the deposit is the guest's money. An
 * agent session creates a request for one reservation, the guest approves or
 * declines it on the website, and `submitAgentBooking` only proceeds for an
 * agent session when it can claim an approved, unexpired request.
 *
 * Amounts are snapshotted from the reservation and the apartment at request
 * time; the agent never supplies them.
 */

import type { PoolClient } from 'pg'
import { query, withTransaction } from '../db/pool'
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../utils/errors'
import { logger } from '../middleware/logger'
import { assertDepositWithinLimit } from './agent-spending-limits.service'

/** How long a request stays pending/approved before it lapses. */
export const APPROVAL_TTL_MS = 15 * 60 * 1000

export const APPROVAL_STATUSES = ['pending', 'approved', 'declined', 'expired', 'used'] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

export interface ApprovalRow {
  id: string
  tenant_id: string
  user_id: string
  reservation_id: string
  agent_wallet: string | null
  deposit_amount: string
  remaining_amount: string
  total_amount: string
  asset_code: string
  status: ApprovalStatus
  expires_at: Date | string
  decided_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
}

/** Row joined with what the website needs to render a card. */
export interface ApprovalDetailRow extends ApprovalRow {
  apartment_id: string
  apartment_name: string | null
  apartment_address: unknown
  image_url: string | null
  check_in_date: Date | string
  check_out_date: Date | string
}

export interface ApprovalView {
  id: string
  status: ApprovalStatus
  reservation_id: string
  apartment: {
    id: string
    name: string | null
    location: string | null
    image_url: string | null
  }
  check_in: string
  check_out: string
  deposit: string
  remaining: string
  total: string
  currency: string
  expires_at: string
  created_at: string
  decided_at?: string
  /**
   * Where the guest answers. Present only when SAFETRUST_APP_URL is configured:
   * a guessed link would send the guest to the wrong site.
   */
  approval_url?: string
}

export interface CreateApprovalParams {
  reservationId: string
  userId: string
  tenantId: string
  agentWallet?: string | null
  ip?: string | null
}

export interface ListApprovalsParams {
  userId: string
  tenantId: string
  status?: ApprovalStatus
  limit?: number
}

export interface DecideApprovalParams {
  approvalId: string
  userId: string
  tenantId: string
  decision: 'approve' | 'decline'
  ip?: string | null
}

/** NUMERIC(20,7) carries seven decimals; keep arithmetic in those units. */
const AMOUNT_DECIMALS = 7
const AMOUNT_FACTOR = 10n ** BigInt(AMOUNT_DECIMALS)

/**
 * Read a NUMERIC(20,7) value as integer units of 10^-7. Decimal strings from
 * the driver are parsed digit by digit: going through `Number` would round a
 * value the guest is about to approve, and the contract settles the exact units.
 */
function parseApprovalUnits(value: string | number | null | undefined): bigint {
  if (value === null || value === undefined || value === '') return 0n
  const text = String(value).trim()
  if (!/^-?\d+(\.\d+)?$/.test(text)) return 0n
  const negative = text.startsWith('-')
  const unsigned = negative ? text.slice(1) : text
  const [whole, fraction = ''] = unsigned.split('.')
  const units = BigInt(whole || '0') * AMOUNT_FACTOR + BigInt(fraction.padEnd(AMOUNT_DECIMALS, '0').slice(0, AMOUNT_DECIMALS))
  return negative ? -units : units
}

/** Render integer 10^-7 units as the 7-decimal string the contract expects. */
function formatApprovalUnits(units: bigint): string {
  const negative = units < 0n
  const abs = negative ? -units : units
  const whole = abs / AMOUNT_FACTOR
  const fraction = (abs % AMOUNT_FACTOR).toString().padStart(AMOUNT_DECIMALS, '0')
  return `${negative ? '-' : ''}${whole}.${fraction}`
}

/**
 * A claimed approval is handed back only when the submission definitively never
 * reached the network. `pending_confirmation` is still in flight and
 * `ledger_confirmed` is queued for retry; releasing either would let a second
 * /submit spend the same approval twice.
 */
export function shouldReleaseApprovalClaim(stage: string | undefined | null): boolean {
  return stage === 'xdr_issued' || stage === 'dead_letter'
}

/** Amounts are NUMERIC(20,7) in the database and decimal strings on the wire. */
export function formatApprovalAmount(value: string | number | null | undefined): string {
  return formatApprovalUnits(parseApprovalUnits(value))
}

function toIsoString(value: Date | string): string {
  if (value instanceof Date) return value.toISOString()
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString()
}

/**
 * `apartments.address` is an unconstrained JSONB column, so the location shown
 * on the approval card is assembled defensively: never throw on a shape we did
 * not expect, and never invent a place.
 */
export function formatApprovalLocation(address: unknown): string | null {
  // Some rows were written as a bare string before the column carried objects.
  if (typeof address === 'string') {
    const trimmed = address.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (!address || typeof address !== 'object') return null
  const record = address as Record<string, unknown>
  // A preformatted label wins: either the whole location or nothing.
  const label = record.location
  if (typeof label === 'string' && label.trim().length > 0) {
    return label.trim()
  }
  const parts: string[] = []
  for (const key of ['city', 'neighborhood', 'region', 'country']) {
    const raw = record[key]
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const value = raw.trim()
      if (!parts.includes(value)) parts.push(value)
    }
  }
  return parts.length > 0 ? parts.slice(0, 2).join(', ') : null
}

const DETAIL_SELECT = `
  SELECT a.id, a.tenant_id, a.user_id, a.reservation_id, a.agent_wallet,
         a.deposit_amount, a.remaining_amount, a.total_amount, a.asset_code,
         a.status, a.expires_at, a.decided_at, a.created_at, a.updated_at,
         r.apartment_id, r.check_in_date, r.check_out_date,
         p.name AS apartment_name, p.address AS apartment_address,
         (
           SELECT i.image_url
             FROM safetrust.apartment_images i
            WHERE i.apartment_id = p.id
            ORDER BY i.uploaded_at ASC NULLS LAST
            LIMIT 1
         ) AS image_url
    FROM safetrust.agent_approval_requests a
    JOIN safetrust.reservations r ON r.id = a.reservation_id
    JOIN safetrust.apartments p ON p.id = r.apartment_id
`

/**
 * The page where the guest answers a request. Configuration, not invention: an
 * unset SAFETRUST_APP_URL means no link is advertised at all.
 */
export function approvalUrl(approvalId: string): string | undefined {
  const base = process.env.SAFETRUST_APP_URL?.trim()
  if (!base) return undefined
  return `${base.replace(/\/+$/, '')}/approvals/${encodeURIComponent(approvalId)}`
}

/** Response shape shared by every route in this feature. */
export function toApprovalView(row: ApprovalDetailRow): ApprovalView {
  const url = approvalUrl(row.id)
  return {
    id: row.id,
    status: row.status,
    reservation_id: row.reservation_id,
    apartment: {
      id: row.apartment_id,
      name: row.apartment_name ?? null,
      location: formatApprovalLocation(row.apartment_address),
      image_url: row.image_url ?? null,
    },
    check_in: toIsoString(row.check_in_date),
    check_out: toIsoString(row.check_out_date),
    deposit: formatApprovalAmount(row.deposit_amount),
    remaining: formatApprovalAmount(row.remaining_amount),
    total: formatApprovalAmount(row.total_amount),
    currency: row.asset_code,
    expires_at: toIsoString(row.expires_at),
    created_at: toIsoString(row.created_at),
    ...(row.decided_at ? { decided_at: toIsoString(row.decided_at) } : {}),
    ...(url ? { approval_url: url } : {}),
  }
}

async function loadDetail(
  where: string,
  params: unknown[],
  client?: PoolClient
): Promise<ApprovalDetailRow | undefined> {
  const sql = `${DETAIL_SELECT} WHERE ${where} LIMIT 1`
  const result = client
    ? await client.query<ApprovalDetailRow>(sql, params)
    : await query<ApprovalDetailRow>(sql, params)
  return result.rows[0]
}

/**
 * Mark lapsed live requests as expired. The partial index predicate cannot use
 * NOW(), so this runs before any read that would treat a live row as usable,
 * and again from the periodic sweep.
 */
export async function expireApprovalRequests(
  scope?: { userId?: string; tenantId?: string },
  client?: PoolClient
): Promise<number> {
  const params: unknown[] = []
  const filters: string[] = []
  if (scope?.userId) {
    params.push(scope.userId)
    filters.push(`user_id = $${params.length}`)
  }
  if (scope?.tenantId) {
    params.push(scope.tenantId)
    filters.push(`tenant_id = $${params.length}`)
  }
  const sql = `
    UPDATE safetrust.agent_approval_requests
       SET status = 'expired', updated_at = NOW()
     WHERE status IN ('pending', 'approved')
       AND expires_at <= NOW()
       ${filters.length > 0 ? `AND ${filters.join(' AND ')}` : ''}
  `
  const result = client ? await client.query(sql, params) : await query(sql, params)
  return result.rowCount ?? 0
}

/**
 * Create (or return the existing live) approval request for a reservation.
 *
 * Idempotent on purpose: an agent that retries after a dropped response gets
 * the same request back instead of a unique-violation error.
 */
export async function createApprovalRequest(
  params: CreateApprovalParams
): Promise<{ approval: ApprovalView; created: boolean }> {
  const { reservationId, userId, tenantId, agentWallet, ip } = params

  const outcome = await withTransaction(async (client) => {
    const reservationRes = await client.query<{
      id: string
      guest_id: string
      apartment_id: string
      total_amount: string
      asset_code: string | null
      status: string
      booked_deposit: string | null
    }>(
      // The deposit is the amount already booked into the reservation's escrow,
      // fixed when the escrow was deployed. apartments.warranty_deposit is
      // editable by the host after booking, so approving it would let the two
      // numbers drift apart before the agent submits.
      `SELECT r.id, r.guest_id, r.apartment_id, r.total_amount, r.asset_code, r.status,
              e.amount::text AS booked_deposit
         FROM safetrust.reservations r
         LEFT JOIN safetrust.trustless_work_escrows e ON e.id = r.escrow_id
        WHERE r.id = $1 AND r.tenant_id = $2
        FOR UPDATE OF r`,
      [reservationId, tenantId]
    )
    const reservation = reservationRes.rows[0]
    if (!reservation) {
      throw new NotFoundError('Reservation not found')
    }
    // The approval is the guest's; an agent speaking for another user cannot
    // create one, exactly as /submit refuses a reservation it does not own.
    if (reservation.guest_id !== userId) {
      throw new ForbiddenError('Not your reservation')
    }
    if (reservation.status === 'cancelled' || reservation.status === 'resolved') {
      throw new ConflictError(
        `Reservation is ${reservation.status}; there is no deposit left to approve`,
        { code: 'reservation_not_payable' }
      )
    }

    // Agent sessions must not ask the guest to approve a deposit above the
    // caller's stored max_deposit (#944). Enforced before any row is returned
    // or stored, on the same transaction client.
    if (reservation.booked_deposit) {
      await assertDepositWithinLimit(userId, reservation.booked_deposit, client)
    }

    // Lapse anything stale for this reservation before deciding what is live.
    await client.query(
      `UPDATE safetrust.agent_approval_requests
          SET status = 'expired', updated_at = NOW()
        WHERE reservation_id = $1
          AND status IN ('pending', 'approved')
          AND expires_at <= NOW()`,
      [reservationId]
    )

    const liveRes = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM safetrust.agent_approval_requests
        WHERE reservation_id = $1
          AND status IN ('pending', 'approved')
        LIMIT 1`,
      [reservationId]
    )
    if (liveRes.rows[0]) {
      return { id: liveRes.rows[0].id, created: false }
    }

    // A `used` request inside its window is a submission in flight, not history:
    // its claim can still be given back, and the one-live-per-reservation index
    // has no room for a second row until that claim settles.
    const inFlightRes = await client.query<{ id: string }>(
      `SELECT id FROM safetrust.agent_approval_requests
        WHERE reservation_id = $1
          AND status = 'used'
          AND expires_at > NOW()
        LIMIT 1`,
      [reservationId]
    )
    if (inFlightRes.rows[0]) {
      throw new ConflictError('An approval for this reservation is already funded', {
        code: 'approval_in_flight',
        details: { approval_id: inFlightRes.rows[0].id, approval_status: 'used' },
      })
    }

    if (!reservation.booked_deposit) {
      throw new ConflictError('This reservation has no booked deposit to approve', {
        code: 'deposit_not_booked',
      })
    }

    const totalUnits = parseApprovalUnits(reservation.total_amount)
    const depositUnits = parseApprovalUnits(reservation.booked_deposit)
    if (totalUnits < 0n) {
      throw new ValidationError('Reservation total is not a valid amount')
    }
    if (depositUnits < 0n) {
      throw new ValidationError('Booked deposit is not a valid amount')
    }
    const remainingUnits = totalUnits > depositUnits ? totalUnits - depositUnits : 0n

    const inserted = await client.query<{ id: string }>(
      // A concurrent request for the same reservation loses the race on the
      // one-live index instead of surfacing a unique violation to the agent.
      `INSERT INTO safetrust.agent_approval_requests
         (tenant_id, user_id, reservation_id, agent_wallet,
          deposit_amount, remaining_amount, total_amount, asset_code,
          status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW() + ($9::bigint * interval '1 millisecond'))
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        tenantId,
        userId,
        reservationId,
        agentWallet ?? null,
        formatApprovalUnits(depositUnits),
        formatApprovalUnits(remainingUnits),
        formatApprovalUnits(totalUnits),
        reservation.asset_code ?? 'USDC',
        APPROVAL_TTL_MS,
      ]
    )
    if (inserted.rows[0]) {
      return { id: inserted.rows[0].id, created: true }
    }
    const racedRes = await client.query<{ id: string }>(
      `SELECT id FROM safetrust.agent_approval_requests
        WHERE reservation_id = $1
          AND status IN ('pending', 'approved')
        LIMIT 1`,
      [reservationId]
    )
    if (!racedRes.rows[0]) {
      throw new ConflictError('Could not create the approval request', {
        code: 'approval_conflict',
      })
    }
    return { id: racedRes.rows[0].id, created: false }
  })

  const row = await loadDetail(
    'a.id = $1 AND a.tenant_id = $2',
    [outcome.id, tenantId]
  )
  if (!row) {
    throw new NotFoundError('Approval request not found')
  }

  if (outcome.created) {
    logger.info('agent.approval.requested', {
      approvalId: row.id,
      reservationId,
      userId,
      tenantId,
      agentWallet: agentWallet ?? null,
      deposit: formatApprovalAmount(row.deposit_amount),
      ip: ip ?? null,
    })
  }

  return { approval: toApprovalView(row), created: outcome.created }
}

/**
 * Read one request. Both session kinds are scoped to the guest who owns it: an
 * agent session presents that guest's token, so reading a request that belongs
 * to someone else must fail whether it asks as a user or as an agent. The list
 * path already filters by user_id for both actors.
 */
export async function getApprovalRequest(params: {
  approvalId: string
  userId: string
  tenantId: string
}): Promise<ApprovalView> {
  await expireApprovalRequests({ tenantId: params.tenantId })
  const row = await loadDetail('a.id = $1 AND a.tenant_id = $2', [params.approvalId, params.tenantId])
  if (!row) {
    throw new NotFoundError('Approval request not found')
  }
  if (row.user_id !== params.userId) {
    throw new ForbiddenError('Not your approval request')
  }
  return toApprovalView(row)
}

/** A guest's own requests, newest first. */
export async function listApprovalRequests(params: ListApprovalsParams): Promise<ApprovalView[]> {
  const status = params.status
  if (status !== undefined && !APPROVAL_STATUSES.includes(status)) {
    throw new ValidationError(
      `status must be one of ${APPROVAL_STATUSES.join(', ')}`
    )
  }
  const limit = params.limit ?? 20

  await expireApprovalRequests({ userId: params.userId, tenantId: params.tenantId })

  const values: unknown[] = [params.userId, params.tenantId]
  let statusFilter = "AND a.status IN ('pending', 'approved')"
  if (status) {
    values.push(status)
    statusFilter = `AND a.status = $${values.length}`
  }
  values.push(limit)

  const result = await query<ApprovalDetailRow>(
    `${DETAIL_SELECT}
      WHERE a.user_id = $1 AND a.tenant_id = $2
        ${statusFilter}
      ORDER BY a.created_at DESC
      LIMIT $${values.length}`,
    values
  )
  return result.rows.map(toApprovalView)
}

/**
 * Approve or decline. User sessions only: the route rejects an agent session
 * before reaching this function, and the query is additionally scoped to the
 * guest who owns the request.
 */
export async function decideApproval(params: DecideApprovalParams): Promise<ApprovalView> {
  const { approvalId, userId, tenantId, decision, ip } = params
  const nextStatus: ApprovalStatus = decision === 'approve' ? 'approved' : 'declined'

  await expireApprovalRequests({ tenantId })

  const updated = await query<{ id: string; reservation_id: string; status: ApprovalStatus }>(
    `UPDATE safetrust.agent_approval_requests
        SET status = $1, decided_at = NOW(), updated_at = NOW()
      WHERE id = $2
        AND tenant_id = $3
        AND user_id = $4
        AND status = 'pending'
        AND expires_at > NOW()
      RETURNING id, reservation_id, status`,
    [nextStatus, approvalId, tenantId, userId]
  )

  if (!updated.rows[0]) {
    // Distinguish "no such request for this guest" from "too late".
    const existing = await loadDetail('a.id = $1 AND a.tenant_id = $2', [approvalId, tenantId])
    if (!existing || existing.user_id !== userId) {
      throw new NotFoundError('Approval request not found')
    }
    if (existing.status === 'expired' || new Date(existing.expires_at).getTime() <= Date.now()) {
      throw new ConflictError('Approval request has expired', { code: 'approval_expired' })
    }
    throw new ConflictError(
      `Approval request is already ${existing.status}`,
      { code: 'approval_not_pending' }
    )
  }

  logger.info(`agent.approval.${nextStatus}`, {
    approvalId: updated.rows[0].id,
    reservationId: updated.rows[0].reservation_id,
    userId,
    tenantId,
    ip: ip ?? null,
  })

  const row = await loadDetail('a.id = $1 AND a.tenant_id = $2', [approvalId, tenantId])
  if (!row) {
    throw new NotFoundError('Approval request not found')
  }
  return toApprovalView(row)
}

/**
 * Claim the approved request that lets an agent session submit this deposit.
 *
 * One conditional UPDATE is the whole claim: `status = 'approved' AND
 * expires_at > NOW()` means an approval can be used exactly once, and a lapsed
 * one can never be used. Called by `submitAgentBooking` before it submits.
 */
export async function claimApprovalForSubmit(params: {
  reservationId: string
  tenantId: string
}): Promise<{ approvalId: string; amount: string }> {
  const claimed = await query<{ id: string; amount: string }>(
    `UPDATE safetrust.agent_approval_requests
        SET status = 'used', updated_at = NOW()
      WHERE reservation_id = $1
        AND tenant_id = $2
        AND status = 'approved'
        AND expires_at > NOW()
      RETURNING id, deposit_amount::text AS amount`,
    [params.reservationId, params.tenantId]
  )
  const row = claimed.rows[0]
  if (!row) {
    throw new ForbiddenError(
      'This deposit needs the guest\'s approval before the agent can submit it',
      {
        code: 'approval_required',
        details: await approvalRequiredDetails(params.reservationId, params.tenantId),
      }
    )
  }
  logger.info('agent.approval.used', {
    approvalId: row.id,
    reservationId: params.reservationId,
    tenantId: params.tenantId,
  })
  return { approvalId: row.id, amount: row.amount }
}

/**
 * Details attached to the 403: the request the agent should poll (`approval_id`)
 * and, when there is no live one, why (`approval_status`), so the agent can tell
 * "ask again" from "still waiting".
 */
async function approvalRequiredDetails(
  reservationId: string,
  tenantId: string
): Promise<Record<string, unknown>> {
  // A lapsed row still reads 'pending' or 'approved' in the column until
  // something expires it, so answer from the lifecycle state the guest would
  // see, not the raw status.
  await expireApprovalRequests({ tenantId })

  const latest = await query<{ id: string; status: ApprovalStatus }>(
    `SELECT id, status
       FROM safetrust.agent_approval_requests
      WHERE reservation_id = $1 AND tenant_id = $2
      ORDER BY created_at DESC
      LIMIT 1`,
    [reservationId, tenantId]
  )
  const row = latest.rows[0]
  if (!row) {
    return { approval_status: 'none' }
  }
  return { approval_id: row.id, approval_status: row.status }
}

/**
 * Give a claimed approval back after a submission that never landed. Only a
 * `used` row inside its window can be released, so a failed attempt cannot
 * revive an approval that has since lapsed.
 */
export async function releaseApprovalClaim(approvalId: string): Promise<void> {
  try {
    const released = await query<{ id: string }>(
      `UPDATE safetrust.agent_approval_requests
          SET status = 'approved', updated_at = NOW()
        WHERE id = $1
          AND status = 'used'
          AND expires_at > NOW()
        RETURNING id`,
      [approvalId]
    )
    if (released.rows[0]) {
      logger.info('agent.approval.released', { approvalId })
    }
  } catch (error) {
    // Never let the release mask the submission failure that caused it: the
    // guest's approval simply stays spent and the agent asks again.
    logger.warn('agent.approval.release_failed', {
      approvalId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
