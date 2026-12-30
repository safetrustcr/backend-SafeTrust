-- Issue #923: challenges for signing in with only a Stellar wallet. Unlike
-- safetrust.wallet_challenges, no user exists yet when one is issued, so a row
-- is bound to the wallet instead of to a user.
CREATE TABLE IF NOT EXISTS safetrust.wallet_session_challenges (
  challenge_id   UUID        PRIMARY KEY,
  wallet_address TEXT        NOT NULL,
  tenant_id      TEXT        NOT NULL,
  domain         TEXT        NOT NULL,
  network        TEXT        NOT NULL,
  nonce          TEXT        NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_session_challenges_expires_at
  ON safetrust.wallet_session_challenges (expires_at);

COMMENT ON TABLE safetrust.wallet_session_challenges IS
  'Single-use challenges for wallet-only sign-in; a row is deleted when it is redeemed or expires';
