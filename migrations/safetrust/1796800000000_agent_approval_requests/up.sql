-- Agent deposit approvals (issue #943).
--
-- An agent may pay its own x402 fees, but the deposit is the guest's money. The
-- agent asks for approval, the guest approves or declines on the website, and
-- POST /api/v1/bookings/:id/submit refuses an agent session that has no
-- approved, unexpired, unused request for that reservation.
--
-- A request is "live" while it is pending or approved. The partial unique index
-- is the database-level guarantee that one reservation never has two live
-- requests, so /submit can claim exactly one approval.
CREATE TABLE IF NOT EXISTS safetrust.agent_approval_requests (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         VARCHAR(255) NOT NULL DEFAULT 'safetrust',
  -- The guest whose deposit is being approved, not the agent.
  user_id           TEXT NOT NULL REFERENCES safetrust.users(id) ON DELETE CASCADE,
  reservation_id    UUID NOT NULL REFERENCES safetrust.reservations(id) ON DELETE CASCADE,
  -- Verified agent wallet from the session (NULL when the token carried none).
  agent_wallet      TEXT,
  -- Snapshot of the amounts at request time: the reservation total and the
  -- apartment warranty deposit. Never taken from the request body.
  deposit_amount    NUMERIC(20, 7) NOT NULL CHECK (deposit_amount >= 0),
  remaining_amount  NUMERIC(20, 7) NOT NULL CHECK (remaining_amount >= 0),
  total_amount      NUMERIC(20, 7) NOT NULL CHECK (total_amount >= 0),
  asset_code        VARCHAR(10) NOT NULL DEFAULT 'USDC',
  status            VARCHAR(20) NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'used')),
  -- 15 minutes: long enough to read a notification and approve, short enough
  -- that a stale approval cannot fund a deposit days later.
  expires_at        TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '15 minutes'),
  decided_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT agent_approval_requests_decided_at_matches_status CHECK (
    -- pending is the only undecided status, so it is the only one that may not
    -- carry a decision time.
    (status = 'pending' AND decided_at IS NULL)
    OR (status IN ('approved', 'declined', 'used') AND decided_at IS NOT NULL)
    -- A lapsed request may be expired before or after the guest answered: an
    -- approved request that was never submitted expires with its decided_at
    -- intact, which is history worth keeping.
    OR status = 'expired'
  )
);

-- One live request per reservation. Declined, expired and used rows are history
-- and may repeat, so the agent can ask again after a decline.
CREATE UNIQUE INDEX IF NOT EXISTS agent_approval_requests_one_live_per_reservation
  ON safetrust.agent_approval_requests (reservation_id)
  WHERE status IN ('pending', 'approved');

-- The website lists a guest's pending approvals, newest first.
CREATE INDEX IF NOT EXISTS idx_agent_approval_requests_user_status
  ON safetrust.agent_approval_requests (user_id, created_at DESC)
  WHERE status IN ('pending', 'approved');

-- The expiry sweep only ever touches lapsed live rows.
CREATE INDEX IF NOT EXISTS idx_agent_approval_requests_expires_at
  ON safetrust.agent_approval_requests (expires_at)
  WHERE status IN ('pending', 'approved');

CREATE INDEX IF NOT EXISTS idx_agent_approval_requests_tenant
  ON safetrust.agent_approval_requests (tenant_id);

COMMENT ON TABLE safetrust.agent_approval_requests
  IS 'Guest approval of an agent-initiated deposit (issue #943). Live statuses: pending, approved.';
COMMENT ON COLUMN safetrust.agent_approval_requests.user_id
  IS 'The guest whose deposit needs approval (reservations.guest_id).';
COMMENT ON COLUMN safetrust.agent_approval_requests.agent_wallet
  IS 'Verified agent wallet from the session that asked; NULL when the session carried no wallet claim.';
COMMENT ON COLUMN safetrust.agent_approval_requests.status
  IS 'pending -> approved -> used (by /submit), or pending -> declined | expired.';
COMMENT ON COLUMN safetrust.agent_approval_requests.expires_at
  IS 'Approval expires 15 minutes after creation; an expired approval can never fund a deposit.';
