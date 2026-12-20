import { query } from '../db/pool'
import { requireTenant } from '../db/tenant'
import { PoolClient } from 'pg'
import { isReservationStatus, type Reservation } from '../domain'

/**
 * `reservation.total_amount` disposition: NON-BINDING QUOTE.
 *
 * The value comes from the client at reservation creation and is stored as the
 * booking-time price snapshot (see the column comment in the create_reservations
 * migration). It is logged by `reservation.service` and returned for display.
 * Nothing in this service bills, funds, refunds or settles from it: the amount
 * held and released on-chain is the escrow `amount` on trustless_work_escrows,
 * which Trustless Work reports through the signed escrow webhooks.
 *
 * If `total_amount` ever drives a charge, it must first be derived server-side
 * from apartment pricing and availability before the insert, replacing the
 * client value.
 */

export interface ReservationRow {
  id: string
  status: string
  check_in_date: Date | string
  check_out_date: Date | string
  total_amount: string | number
  asset_code: string
  guest_id: string
  escrow_id: string | null
  cancelled_by?: string | null
  cancelled_at?: Date | string | null
  cancel_reason?: string | null
  apartment_id: string
  apartment_name: string
  owner_id: string
  contract_id: string | null
}

export interface CreateReservationRecordInput {
  /** Verified session tenant written to the reservation. */
  tenantId: string
  guestId: string
  apartmentId: string
  checkInDate: string
  checkOutDate: string
  totalAmount: number
  assetCode: string
}

interface ReservationInsertRow {
  id: string
  apartment_id: string
  guest_id: string
  status: string
  check_in_date: Date | string
  check_out_date: Date | string
  total_amount: string
  asset_code: string
  escrow_id: string | null
  created_at: Date | string | null
  tenant_id: string
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value
}

export async function createReservation(
  input: CreateReservationRecordInput
): Promise<Reservation | null> {
  const result = await query<ReservationInsertRow>(
    `INSERT INTO safetrust.reservations (
       tenant_id, apartment_id, guest_id, check_in_date, check_out_date,
       total_amount, asset_code, status
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
     RETURNING id, apartment_id, guest_id, status, check_in_date, check_out_date,
               total_amount::text AS total_amount, asset_code, escrow_id,
               created_at, tenant_id`,
    [
      requireTenant(input.tenantId),
      input.apartmentId,
      input.guestId,
      input.checkInDate,
      input.checkOutDate,
      input.totalAmount,
      input.assetCode,
    ]
  )

  const reservation = result.rows[0]
  if (!reservation) return null

  if (!isReservationStatus(reservation.status)) {
    throw new Error(`Invalid reservation status returned from database: ${reservation.status}`)
  }

  return {
    id: reservation.id,
    apartment_id: reservation.apartment_id,
    guest_id: reservation.guest_id,
    status: reservation.status,
    check_in_date: toIsoString(reservation.check_in_date),
    check_out_date: toIsoString(reservation.check_out_date),
    total_amount: Number(reservation.total_amount),
    asset_code: reservation.asset_code,
    escrow_id: reservation.escrow_id,
    ...(reservation.created_at != null && { created_at: toIsoString(reservation.created_at) }),
    tenant_id: reservation.tenant_id,
  }
}

/**
 * Return the tenant that owns `reservationId`, or null when no such
 * reservation exists. Read-only lookup used to resolve the tenant before an
 * escrow is written for the reservation.
 */
export async function findReservationTenantId(
  reservationId: string
): Promise<string | null> {
  const result = await query<{ tenant_id: string }>(
    'SELECT tenant_id FROM safetrust.reservations WHERE id = $1',
    [reservationId]
  )
  return result.rows[0]?.tenant_id ?? null
}

export async function linkEscrowToReservation(
  reservationId: string,
  escrowId: string,
  tenantId: string,
  client?: TransactionClient
): Promise<void> {
  const db: TransactionClient = client ?? { query }
  const tenant = requireTenant(tenantId)

  const result = await db.query(
    `
      UPDATE safetrust.reservations
      SET
        escrow_id = $1,
        status = 'escrow_created',
        updated_at = NOW()
      WHERE id = $2
        AND tenant_id = $3
        AND status = 'pending'
        AND (escrow_id IS NULL OR escrow_id = $1)
    `,
    [escrowId, reservationId, tenant]
  ) as { rowCount?: number | null }

  // No row means the reservation is missing, already linked to another escrow, or not pending.
  if (!result?.rowCount) {
    // Allow a completed same-escrow link to be retried (idempotent no-op).
    const existing = (await db.query(
      `SELECT id, escrow_id FROM safetrust.reservations WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
      [reservationId, tenant]
    )) as { rows?: Array<{ id: string; escrow_id: string | null }> }

    if (existing?.rows?.[0] && existing.rows[0].escrow_id === escrowId) {
      return
    }

    throw new Error(
      `Reservation ${reservationId} was not linked: no matching pending unlinked reservation for tenant ${tenantId}`
    )
  }
}

export type TransactionClient = PoolClient | { query: (text: string, params?: unknown[]) => Promise<unknown> }

export async function mirrorReservationStatus(
  escrowId: string,
  status: string,
  tenantId: string,
  client?: TransactionClient
): Promise<void> {
  const db: TransactionClient = client ?? { query }
  await db.query(
    `
      UPDATE safetrust.reservations
      SET
        status = $1,
        updated_at = NOW()
      WHERE escrow_id = $2
        AND tenant_id = $3
    `,
    [status, escrowId, requireTenant(tenantId)]
  )
}

export async function mirrorReservationStatusInTransaction(
  client: PoolClient,
  escrowId: string,
  status: string,
  tenantId: string
): Promise<void> {
  await client.query(
    `UPDATE safetrust.reservations
     SET status = $1, updated_at = NOW()
     WHERE escrow_id = $2 AND tenant_id = $3`,
    [status, escrowId, tenantId]
  )
}

export async function findReservationsByParty(
  userId: string,
  role?: 'guest' | 'host',
  limit: number = 50,
  offset: number = 0
): Promise<ReservationRow[]> {
  let whereClause = '(r.guest_id = $1 OR a.owner_id = $1)'
  if (role === 'guest') {
    whereClause = 'r.guest_id = $1'
  } else if (role === 'host') {
    whereClause = 'a.owner_id = $1'
  }

  const sql = `
    SELECT
      r.id,
      r.status,
      r.check_in_date,
      r.check_out_date,
      r.total_amount,
      r.asset_code,
      r.guest_id,
      r.escrow_id,
      r.cancelled_by,
      r.cancelled_at,
      r.cancel_reason,
      a.id AS apartment_id,
      a.name AS apartment_name,
      a.owner_id,
      e.contract_id
    FROM safetrust.reservations r
    JOIN safetrust.apartments a ON a.id = r.apartment_id
    LEFT JOIN safetrust.trustless_work_escrows e ON e.id = r.escrow_id
    WHERE ${whereClause}
    ORDER BY r.check_in_date DESC, r.id DESC
    LIMIT $2 OFFSET $3
  `

  const result = await query<ReservationRow>(sql, [userId, limit, offset])
  return result.rows
}

export async function findReservationById(
  id: string
): Promise<ReservationRow | null> {
  const sql = `
    SELECT
      r.id,
      r.status,
      r.check_in_date,
      r.check_out_date,
      r.total_amount,
      r.asset_code,
      r.guest_id,
      r.escrow_id,
      r.cancelled_by,
      r.cancelled_at,
      r.cancel_reason,
      a.id AS apartment_id,
      a.name AS apartment_name,
      a.owner_id,
      e.contract_id
    FROM safetrust.reservations r
    JOIN safetrust.apartments a ON a.id = r.apartment_id
    LEFT JOIN safetrust.trustless_work_escrows e ON e.id = r.escrow_id
    WHERE r.id = $1
  `

  const result = await query<ReservationRow>(sql, [id])
  return result.rows[0] ?? null
}

export async function updateReservationCancellation(
  id: string,
  userId: string,
  reason?: string | null
): Promise<boolean> {
  const sql = `
    UPDATE safetrust.reservations r
    SET
      status = 'cancelled',
      updated_at = NOW(),
      cancelled_by = $2,
      cancelled_at = NOW(),
      cancel_reason = $3
    FROM safetrust.apartments a
    WHERE r.id = $1
      AND a.id = r.apartment_id
      AND (r.guest_id = $2 OR a.owner_id = $2)
      AND r.status IN ('pending', 'escrow_created')
    RETURNING r.id
  `

  const result = await query<{ id: string }>(sql, [id, userId, reason ?? null])
  return (result.rowCount ?? 0) > 0
}
