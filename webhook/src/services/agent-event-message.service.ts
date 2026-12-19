'use strict'

import { withTransaction } from '../db/pool'
import {
  findApartmentMessagingParties,
  insertConversationMessage,
  upsertConversation,
} from '../repositories/conversation.repository'
import { logger } from '../middleware/logger'
import {
  AGENT_EVENT_TYPES,
  AgentEventType,
  agentBookingCreatedText,
  agentDepositApprovedText,
  agentDepositDeclinedText,
  agentHoldPlacedText,
} from './agent-event-messages'

// ── Types ──────────────────────────────────────────────────────────────────────

export interface AgentEventMessageContext {
  tenantId:   string
  apartmentId: string
  guestId:    string
  createdVia: 'web' | 'agent'
}

interface PostAgentEventMessageInput extends AgentEventMessageContext {
  eventType: AgentEventType
  expiresAt?: string | Date
  checkIn?: string
  checkOut?: string
  amount?: string | number
  /** Reservation-scoped key that makes retries idempotent. */
  dedupeKey?: string
}

// ── Service ────────────────────────────────────────────────────────────────────

/**
 * Best-effort automated agent-event message into the guest–host conversation.
 *
 * Runs after the business action has committed, in its own transaction that
 * upserts the conversation and inserts the message together. A failure is
 * logged and swallowed so it never rolls back or fails the hold, booking or
 * approval. Only `created_via = 'agent'` actions post messages. The message
 * sender is the guest. Existing conversations that are not active (blocked or
 * archived) are skipped, matching the Hasura chat write rule.
 */
export async function postAgentEventMessage(
  input: PostAgentEventMessageInput
): Promise<{ conversationId: string; messageId: string } | null> {
  if (input.createdVia !== 'agent') return null

  try {
    return await withTransaction(async (client) => {
      const apartment = await findApartmentMessagingParties(client, input.apartmentId)
      if (!apartment) {
        throw new Error(`Apartment ${input.apartmentId} not found for agent message`)
      }

      const body = buildBody(input, apartment.name)
      const conversation = await upsertConversation(client, {
        apartmentId: input.apartmentId,
        hostId: apartment.owner_id,
        guestId: input.guestId,
        tenantId: input.tenantId,
      })
      if (conversation.status !== 'active') {
        logger.info('agent_event_message.conversation_not_active', {
          eventType: input.eventType,
          conversationId: conversation.id,
          status: conversation.status,
        })
        return null
      }

      const message = await insertConversationMessage(client, {
        conversationId: conversation.id,
        senderId: input.guestId,
        body,
        isAutomated: true,
        eventType: input.eventType,
        tenantId: input.tenantId,
        ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
      })
      if (!message) return null

      return { conversationId: conversation.id, messageId: message.id }
    })
  } catch (error) {
    logger.error('agent_event_message.failed', {
      eventType: input.eventType,
      apartmentId: input.apartmentId,
      guestId: input.guestId,
      error,
    })
    return null
  }
}

function buildBody(input: PostAgentEventMessageInput, apartmentName: string): string {
  switch (input.eventType) {
    case AGENT_EVENT_TYPES.holdPlaced:
      if (input.expiresAt === undefined) {
        throw new Error('expiresAt is required for agent_hold_placed')
      }
      return agentHoldPlacedText({ apartment: apartmentName, expiresAt: input.expiresAt })
    case AGENT_EVENT_TYPES.bookingCreated:
      if (input.checkIn === undefined || input.checkOut === undefined) {
        throw new Error('checkIn and checkOut are required for agent_booking_created')
      }
      return agentBookingCreatedText({
        apartment: apartmentName,
        checkIn: input.checkIn,
        checkOut: input.checkOut,
      })
    case AGENT_EVENT_TYPES.depositApproved:
      if (input.amount === undefined) {
        throw new Error('amount is required for agent_deposit_approved')
      }
      return agentDepositApprovedText({ amount: input.amount })
    case AGENT_EVENT_TYPES.depositDeclined:
      return agentDepositDeclinedText()
  }
}

export async function postAgentHoldPlacedMessage(
  input: AgentEventMessageContext & { expiresAt: string | Date }
): Promise<{ conversationId: string; messageId: string } | null> {
  return postAgentEventMessage({
    ...input,
    eventType: AGENT_EVENT_TYPES.holdPlaced,
  })
}

export async function postAgentBookingCreatedMessage(
  input: AgentEventMessageContext & { checkIn: string; checkOut: string; dedupeKey?: string }
): Promise<{ conversationId: string; messageId: string } | null> {
  return postAgentEventMessage({
    ...input,
    eventType: AGENT_EVENT_TYPES.bookingCreated,
  })
}

export async function postAgentDepositApprovedMessage(
  input: AgentEventMessageContext & { amount: string | number }
): Promise<{ conversationId: string; messageId: string } | null> {
  return postAgentEventMessage({
    ...input,
    eventType: AGENT_EVENT_TYPES.depositApproved,
  })
}

export async function postAgentDepositDeclinedMessage(
  input: AgentEventMessageContext
): Promise<{ conversationId: string; messageId: string } | null> {
  return postAgentEventMessage({
    ...input,
    eventType: AGENT_EVENT_TYPES.depositDeclined,
  })
}
