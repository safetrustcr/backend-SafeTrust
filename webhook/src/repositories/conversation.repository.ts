'use strict'

import { PoolClient } from 'pg'

// ── Types ──────────────────────────────────────────────────────────────────────

export interface UpsertConversationInput {
  apartmentId: string
  hostId:      string
  guestId:     string
  tenantId?:   string
}

export interface InsertMessageInput {
  conversationId: string
  senderId:       string
  body:           string
  isAutomated:    boolean
  eventType:      string | null
  tenantId?:      string
}

export interface ConversationMessage {
  id:              string
  conversation_id: string
  body:            string
  is_automated:    boolean
  event_type:      string | null
  created_at:      string
}

export interface ApartmentMessagingParties {
  name:     string
  owner_id: string
}

// ── Queries ────────────────────────────────────────────────────────────────────

/** Load the apartment name and owner (host) for a conversation write. */
export async function findApartmentMessagingParties(
  client: PoolClient,
  apartmentId: string
): Promise<ApartmentMessagingParties | undefined> {
  const result = await client.query<ApartmentMessagingParties>(
    `SELECT name, owner_id
       FROM safetrust.apartments
      WHERE id = $1 AND deleted_at IS NULL`,
    [apartmentId]
  )

  return result.rows[0]
}

/**
 * Return the conversation id for (apartment, host, guest), creating the row
 * when it does not exist. Idempotency is enforced by the `unique_conversation`
 * constraint so parallel writes converge on one row. `DO UPDATE` is used so
 * `RETURNING` yields the id on both the insert and conflict paths; it changes
 * nothing on an existing conversation.
 */
export async function upsertConversation(
  client: PoolClient,
  input: UpsertConversationInput
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO safetrust.conversations
       (apartment_id, host_id, guest_id, status, tenant_id)
     VALUES ($1, $2, $3, 'active', $4)
     ON CONFLICT ON CONSTRAINT unique_conversation
     DO UPDATE SET status = safetrust.conversations.status
     RETURNING id`,
    [
      input.apartmentId,
      input.hostId,
      input.guestId,
      input.tenantId ?? 'safetrust',
    ]
  )

  return result.rows[0].id
}

/** Append a message to a safetrust conversation. */
export async function insertConversationMessage(
  client: PoolClient,
  input: InsertMessageInput
): Promise<ConversationMessage> {
  const result = await client.query<ConversationMessage>(
    `INSERT INTO safetrust.messages
       (conversation_id, sender_id, body, is_automated, event_type, tenant_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, conversation_id, body, is_automated, event_type, created_at`,
    [
      input.conversationId,
      input.senderId,
      input.body,
      input.isAutomated,
      input.eventType,
      input.tenantId ?? 'safetrust',
    ]
  )

  return result.rows[0]
}
