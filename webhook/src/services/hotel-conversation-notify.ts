'use strict'

import { hotelQuery } from '../db/pool'
import { sendHotelConversationMessage } from './hotel-conversation.service'
import { logger } from '../middleware/logger'

// ── Types ──────────────────────────────────────────────────────────────────────

interface HotelEscrowParties {
  reservationId: string
  hostId:        string
  guestId:       string
  escrowId:      string
}

interface NotifyHotelEscrowConversationParams {
  contractId: string
  eventType:  string
  body:       string
}

interface NotifyOptions {
  /** Upper bound on how long a lifecycle response waits for the notification. */
  timeoutMs?: number
}

/**
 * Time budget for a lifecycle notification. Lifecycle handlers await the
 * notification after their transaction commits, so this caps how long a slow
 * database can hold the TrustlessWork callback response open.
 */
export const NOTIFICATION_TIMEOUT_MS = 3_000

class NotificationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`notification exceeded ${timeoutMs}ms time budget`)
    this.name = 'NotificationTimeoutError'
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Resolve hotel reservation + host/guest UUIDs for a TrustlessWork contract id.
 * Returns null when the contract is not a hotel_industry escrow.
 */
export async function resolveHotelEscrowParties(
  contractId: string
): Promise<HotelEscrowParties | null> {
  // Hotel escrows are rows of hotel_industry.escrow_transactions, so the whole
  // lookup stays inside the hotel_industry database. A contract id that only
  // exists in safetrust is not a hotel escrow and resolves to null.
  const result = await hotelQuery<{
    reservation_id:        string
    escrow_transaction_id: string
    host_id:               string
    guest_id:              string
  }>(
    `SELECT
       escrow.reservation_id,
       escrow.id       AS escrow_transaction_id,
       host.user_id    AS host_id,
       guest.user_id   AS guest_id
     FROM hotel_industry.escrow_transactions escrow
     JOIN hotel_industry.escrow_transaction_users host
       ON host.escrow_transaction_id = escrow.id
      AND UPPER(host.role) IN ('OWNER', 'HOST')
     JOIN hotel_industry.escrow_transaction_users guest
       ON guest.escrow_transaction_id = escrow.id
      AND UPPER(guest.role) IN ('RENTER', 'GUEST')
     WHERE escrow.contract_id = $1
     ORDER BY host.is_primary DESC NULLS LAST, guest.is_primary DESC NULLS LAST,
              host.user_id, guest.user_id
     LIMIT 1`,
    [contractId]
  )

  const row = result.rows[0]
  if (!row) return null

  return {
    reservationId: row.reservation_id,
    hostId:        row.host_id,
    guestId:       row.guest_id,
    escrowId:      row.escrow_transaction_id,
  }
}

/**
 * Settle with `work`, or reject once `timeoutMs` elapses. The budget bounds
 * how long the caller waits; it does not cancel `work`, whose transaction
 * either commits or rolls back on its own.
 */
async function withinTimeBudget<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new NotificationTimeoutError(timeoutMs)), timeoutMs)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function deliverHotelEscrowMessage({
  contractId,
  eventType,
  body,
}: NotifyHotelEscrowConversationParams): Promise<void> {
  const parties = await resolveHotelEscrowParties(contractId)

  if (!parties) {
    logger.info('hotel_conversation.notification_skipped', { contractId, reason: 'no_parties' })
    return
  }

  await sendHotelConversationMessage({
    reservationId:       parties.reservationId,
    hostId:              parties.hostId,
    guestId:             parties.guestId,
    escrowTransactionId: parties.escrowId,
    senderId:            parties.guestId,
    body,
    isAutomated:         true,
    eventType,
  })

  logger.info('hotel_conversation.notification_sent', { contractId, eventType })
}

// ── Service ────────────────────────────────────────────────────────────────────

/**
 * Best-effort automated lifecycle message into the hotel conversation.
 *
 * Calls the conversation service in-process and resolves within
 * `NOTIFICATION_TIMEOUT_MS`. Never throws — escrow status updates must not
 * fail or stall because of messaging.
 */
export async function notifyHotelEscrowConversation(
  params: NotifyHotelEscrowConversationParams,
  { timeoutMs = NOTIFICATION_TIMEOUT_MS }: NotifyOptions = {}
): Promise<void> {
  const work = deliverHotelEscrowMessage(params)
  // The timeout may win the race; keep a late rejection from going unhandled.
  work.catch(() => undefined)

  try {
    await withinTimeBudget(work, timeoutMs)
  } catch (error) {
    logger.error('hotel_conversation.notification_failed', {
      contractId: params.contractId,
      eventType: params.eventType,
      error,
    })
  }
}

export default {
  resolveHotelEscrowParties,
  notifyHotelEscrowConversation,
}
