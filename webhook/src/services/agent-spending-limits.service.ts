'use strict'

import db, { Queryable } from '../db/pool'
import {
  AGENT_SPENDING_LIMITS_ASSET_CODE,
  DEFAULT_AGENT_SPENDING_LIMITS,
} from '../config/agent-spending-limits'
import { AppError, ForbiddenError } from '../utils/errors'
import { findUserByUid } from '../repositories/user.repository'

/**
 * A user's agent spending limits as the API returns them. Amounts are always
 * decimal strings with exactly 7 fractional digits.
 */
export interface AgentSpendingLimits {
  max_per_call: string
  session_budget: string
  max_deposit: string
  currency: string
  /** null when the user has no stored row and the platform defaults apply. */
  updated_at: string | null
}

interface AgentSpendingLimitsRow {
  max_per_call: string
  session_budget: string
  max_deposit: string
  asset_code: string
  updated_at: Date | string
}

const LIMITS_COLUMNS =
  'max_per_call::text AS max_per_call, session_budget::text AS session_budget, ' +
  'max_deposit::text AS max_deposit, asset_code, updated_at'

const DECIMAL_AMOUNT_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

function invalidSpendingLimit(): AppError {
  return new AppError('Invalid agent spending limit amount', 500, {
    code: 'invalid_spending_limit',
  })
}

/**
 * Format a decimal string to exactly 7 fractional digits without a Number()
 * round-trip, so a large NUMERIC value keeps its exact digits. Reject malformed
 * stored values here so they cannot reach BigInt parsing later.
 */
function toSevenDecimals(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!DECIMAL_AMOUNT_PATTERN.test(trimmed)) {
    throw invalidSpendingLimit()
  }
  const [intPart, fracPart = ''] = trimmed.split('.')
  const int = intPart === '' ? '0' : intPart
  return `${int}.${`${fracPart}0000000`.slice(0, 7)}`
}

function toView(row: AgentSpendingLimitsRow): AgentSpendingLimits {
  return {
    max_per_call: toSevenDecimals(row.max_per_call),
    session_budget: toSevenDecimals(row.session_budget),
    max_deposit: toSevenDecimals(row.max_deposit),
    currency: row.asset_code,
    updated_at: new Date(row.updated_at).toISOString(),
  }
}

function defaultsView(): AgentSpendingLimits {
  return {
    max_per_call: toSevenDecimals(DEFAULT_AGENT_SPENDING_LIMITS.maxPerCall),
    session_budget: toSevenDecimals(DEFAULT_AGENT_SPENDING_LIMITS.sessionBudget),
    max_deposit: toSevenDecimals(DEFAULT_AGENT_SPENDING_LIMITS.maxDeposit),
    currency: AGENT_SPENDING_LIMITS_ASSET_CODE,
    updated_at: null,
  }
}

/**
 * Resolve the canonical `safetrust.users.id` for a caller uid. Reconciled
 * accounts can keep a `users.id` that differs from the Firebase UID, so limits
 * must be read and written under the canonical id (the column is an FK to
 * `users.id`). Accounts whose id already equals the uid resolve to themselves.
 */
async function resolveCanonicalUserId(
  uid: string,
  client?: Queryable
): Promise<string> {
  const user = await findUserByUid(
    uid,
    client as Parameters<typeof findUserByUid>[1]
  )
  return user?.id ?? uid
}

/**
 * A user's stored limits, or the platform defaults when the user has no row.
 */
export async function getAgentSpendingLimits(
  userId: string,
  client: Queryable = db
): Promise<AgentSpendingLimits> {
  const canonicalUserId = await resolveCanonicalUserId(userId, client)
  const result = await client.query<AgentSpendingLimitsRow>(
    `SELECT ${LIMITS_COLUMNS}
       FROM safetrust.agent_spending_limits
      WHERE user_id = $1`,
    [canonicalUserId]
  )
  const row = result.rows[0]
  return row ? toView(row) : defaultsView()
}

export interface AgentSpendingLimitsInput {
  maxPerCall: string
  sessionBudget: string
  maxDeposit: string
}

/**
 * Insert or update a user's limits and return the stored row.
 */
export async function upsertAgentSpendingLimits(
  userId: string,
  tenantId: string,
  input: AgentSpendingLimitsInput
): Promise<AgentSpendingLimits> {
  const canonicalUserId = await resolveCanonicalUserId(userId)
  const result = await db.query<AgentSpendingLimitsRow>(
    `INSERT INTO safetrust.agent_spending_limits
       (user_id, tenant_id, max_per_call, session_budget, max_deposit, asset_code, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       tenant_id = EXCLUDED.tenant_id,
       max_per_call = EXCLUDED.max_per_call,
       session_budget = EXCLUDED.session_budget,
       max_deposit = EXCLUDED.max_deposit,
       asset_code = EXCLUDED.asset_code,
       updated_at = NOW()
     RETURNING ${LIMITS_COLUMNS}`,
    [
      canonicalUserId,
      tenantId,
      input.maxPerCall,
      input.sessionBudget,
      input.maxDeposit,
      AGENT_SPENDING_LIMITS_ASSET_CODE,
    ]
  )
  return toView(result.rows[0])
}

/**
 * Round a decimal amount to its exact 7-decimal atomic (integer) value. Throws
 * a controlled AppError for malformed values so BigInt never raises SyntaxError
 * during request handling.
 */
function toAtomic(value: number | string): bigint {
  const raw =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? value.toFixed(7)
        : ''
      : typeof value === 'string'
        ? value.trim()
        : ''
  if (!DECIMAL_AMOUNT_PATTERN.test(raw)) {
    throw invalidSpendingLimit()
  }
  const [intPart, fracPart = ''] = raw.split('.')
  const int = intPart === '' ? '0' : intPart
  return BigInt(`${int}${`${fracPart}0000000`.slice(0, 7)}`)
}

/** True when `amount` is strictly greater than the decimal `limit`. */
export function exceedsUsdcLimit(amount: number | string, limit: string): boolean {
  return toAtomic(amount) > toAtomic(limit)
}

/**
 * Enforce `max_deposit` for an agent session. Booking creation and resume
 * call this before charging the fee or issuing funding XDR, and the
 * deposit-approval route (#943) calls it before storing an approval request.
 * Refuses with `403 { code: "limit_exceeded", limit: "max_deposit" }` when the
 * deposit exceeds the caller's stored limit; user sessions are never limited.
 */
export async function assertDepositWithinLimit(
  userId: string,
  depositUsdc: number | string,
  client: Queryable = db
): Promise<void> {
  const limits = await getAgentSpendingLimits(userId, client)
  if (exceedsUsdcLimit(depositUsdc, limits.max_deposit)) {
    throw new ForbiddenError(
      `Deposit ${depositUsdc} exceeds the configured max_deposit ${limits.max_deposit}`,
      { code: 'limit_exceeded', details: { limit: 'max_deposit' } }
    )
  }
}
