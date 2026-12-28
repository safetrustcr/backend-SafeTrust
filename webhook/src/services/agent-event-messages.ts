'use strict'

// All agent-event message texts live here so they can be translated later.

export const AGENT_EVENT_TYPES = {
  holdPlaced:      'agent_hold_placed',
  bookingCreated:  'agent_booking_created',
  depositApproved: 'agent_deposit_approved',
  depositDeclined: 'agent_deposit_declined',
} as const

export type AgentEventType =
  (typeof AGENT_EVENT_TYPES)[keyof typeof AGENT_EVENT_TYPES]

function formatTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

function formatAmount(amount: string | number): string {
  const value = Number(amount)
  return Number.isFinite(value) ? value.toFixed(2) : String(amount)
}

export function agentHoldPlacedText(params: {
  apartment: string
  expiresAt: string | Date
}): string {
  return `Your assistant held ${params.apartment} until ${formatTime(params.expiresAt)}.`
}

export function agentBookingCreatedText(params: {
  apartment: string
  checkIn: string
  checkOut: string
}): string {
  return `Your assistant booked ${params.apartment} for ${params.checkIn} to ${params.checkOut}. The deposit is waiting for your approval.`
}

export function agentDepositApprovedText(params: { amount: string | number }): string {
  return `Deposit of ${formatAmount(params.amount)} USDC approved. It is now in escrow.`
}

export function agentDepositDeclinedText(): string {
  return 'You declined the deposit. The booking was not completed.'
}
