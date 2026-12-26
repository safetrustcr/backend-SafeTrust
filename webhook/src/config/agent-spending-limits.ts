/**
 * Single source of truth for the agent spending limits that apply to a user who
 * has no row in `safetrust.agent_spending_limits`, and for the currency the
 * limits are denominated in. Amounts are decimal USDC strings.
 */
export const AGENT_SPENDING_LIMITS_ASSET_CODE = 'USDC'

export interface AgentSpendingLimitDefaults {
  /** Maximum charged per paid call. */
  maxPerCall: string
  /** Maximum cumulative fees per booking session. */
  sessionBudget: string
  /** Maximum escrow deposit the agent may sign. */
  maxDeposit: string
}

/** Platform defaults for a user with no stored agent spending limit row. */
export const DEFAULT_AGENT_SPENDING_LIMITS: AgentSpendingLimitDefaults = {
  maxPerCall: '0.10',
  sessionBudget: '0.15',
  maxDeposit: '200.00',
}
