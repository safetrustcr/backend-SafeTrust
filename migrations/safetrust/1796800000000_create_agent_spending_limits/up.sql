-- Per-user agent spending limits (max per call, session budget, max deposit).
-- GET /api/v1/agent/limits returns the stored row, or the platform defaults in
-- webhook/src/config/agent-spending-limits.ts when a user has no row.
CREATE TABLE IF NOT EXISTS safetrust.agent_spending_limits (
  user_id        TEXT PRIMARY KEY REFERENCES safetrust.users(id) ON DELETE CASCADE,
  tenant_id      VARCHAR(255) NOT NULL DEFAULT 'safetrust',
  max_per_call   NUMERIC(20, 7) NOT NULL CHECK (max_per_call > 0),
  session_budget NUMERIC(20, 7) NOT NULL CHECK (session_budget > 0),
  max_deposit    NUMERIC(20, 7) NOT NULL CHECK (max_deposit > 0),
  asset_code     VARCHAR(10) NOT NULL DEFAULT 'USDC',
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- A single call can never be allowed to spend more than the whole session.
  CONSTRAINT agent_spending_limits_per_call_within_budget
    CHECK (max_per_call <= session_budget)
);

CREATE INDEX IF NOT EXISTS idx_agent_spending_limits_tenant
  ON safetrust.agent_spending_limits (tenant_id);

COMMENT ON TABLE safetrust.agent_spending_limits
  IS 'Per-user agent spending limits. A missing row means the platform defaults apply; the agent uses the lower of its env value and the server value.';
COMMENT ON COLUMN safetrust.agent_spending_limits.max_per_call
  IS 'Maximum charged per paid call, in asset_code units (server-enforced for agent sessions).';
COMMENT ON COLUMN safetrust.agent_spending_limits.session_budget
  IS 'Maximum cumulative fees per booking session (enforced by the agent only).';
COMMENT ON COLUMN safetrust.agent_spending_limits.max_deposit
  IS 'Maximum escrow deposit the agent may sign (server-enforced for agent sessions).';
