-- MPP Session: one-way payment channels on Stellar testnet (#929).
--
-- safetrust.mpp_session_store     AtomicStore entries used by @stellar/mpp's
--                                 stellar.channel: replay markers, the highest
--                                 cumulative commitment of each channel together
--                                 with its signature, and lifecycle markers.
--                                 Updates run under a transaction-scoped
--                                 advisory lock on the key, so concurrent
--                                 vouchers on one channel are serialised across
--                                 every process.
-- safetrust.mpp_session_channels  Channels registered by agents, with the values
--                                 read from the network at registration and the
--                                 state of the closing transaction.
-- safetrust.mpp_session_payments  One row per paid request: how much it added to
--                                 the channel. The sum equals the amount closed.

CREATE TABLE IF NOT EXISTS safetrust.mpp_session_store (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mpp_session_store_key_not_blank CHECK (char_length(btrim(key)) > 0)
);

COMMENT ON TABLE safetrust.mpp_session_store
  IS 'MPP Session AtomicStore. stellar:channel:cumulative:<channel> holds the highest accepted commitment amount and its signature; both are needed to close the channel. Never delete these rows by hand.';

CREATE TABLE IF NOT EXISTS safetrust.mpp_session_channels (
  channel_address VARCHAR(56) PRIMARY KEY
    CHECK (channel_address ~ '^C[A-Z2-7]{55}$'),
  network VARCHAR(32) NOT NULL
    CHECK (network = 'stellar:testnet'),
  funder_address VARCHAR(56) NOT NULL
    CHECK (funder_address ~ '^[GC][A-Z2-7]{55}$'),
  commitment_key VARCHAR(56) NOT NULL
    CHECK (commitment_key ~ '^G[A-Z2-7]{55}$'),
  recipient_address VARCHAR(56) NOT NULL
    CHECK (recipient_address ~ '^G[A-Z2-7]{55}$'),
  token_address VARCHAR(56) NOT NULL
    CHECK (token_address ~ '^C[A-Z2-7]{55}$'),
  wasm_hash CHAR(64) NOT NULL
    CHECK (wasm_hash ~ '^[0-9a-f]{64}$'),
  refund_waiting_period INTEGER NOT NULL CHECK (refund_waiting_period > 0),
  -- Base units (7 decimals for USDC). i128 fits in NUMERIC(39, 0).
  initial_balance NUMERIC(39, 0) NOT NULL CHECK (initial_balance >= 0),
  status VARCHAR(16) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'closing', 'closed')),
  close_reason VARCHAR(32)
    CHECK (close_reason IN ('idle', 'near_empty', 'refund_started', 'operator')),
  close_amount NUMERIC(39, 0) CHECK (close_amount >= 0),
  -- Hash of the latest signed close transaction, stored before it is broadcast
  -- so a retry can look it up instead of paying for a second close.
  close_tx_hash CHAR(64) CHECK (close_tx_hash ~ '^[0-9a-f]{64}$'),
  -- The signed envelope itself, so a retry can resubmit the identical
  -- transaction while its time bounds are still valid. Contains no secret.
  close_tx_envelope TEXT,
  close_tx_expires_at TIMESTAMPTZ,
  close_attempts INTEGER NOT NULL DEFAULT 0 CHECK (close_attempts >= 0),
  close_last_error TEXT,
  closed_at TIMESTAMPTZ,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mpp_session_channels_closed_has_time
    CHECK (status <> 'closed' OR closed_at IS NOT NULL)
);

COMMENT ON TABLE safetrust.mpp_session_channels
  IS 'One-way payment channels registered for MPP Session payments. Values are read from the network at registration; none come from request headers.';

CREATE INDEX IF NOT EXISTS idx_mpp_session_channels_active
  ON safetrust.mpp_session_channels (registered_at)
  WHERE status IN ('open', 'closing');

CREATE INDEX IF NOT EXISTS idx_mpp_session_channels_funder
  ON safetrust.mpp_session_channels (funder_address, registered_at DESC);

CREATE TABLE IF NOT EXISTS safetrust.mpp_session_payments (
  id BIGSERIAL PRIMARY KEY,
  channel_address VARCHAR(56) NOT NULL
    REFERENCES safetrust.mpp_session_channels (channel_address) ON DELETE RESTRICT,
  -- The MPP challenge the voucher answered. Unique: one payment per challenge.
  challenge_id TEXT NOT NULL UNIQUE,
  -- What this request added to the channel, base units.
  amount NUMERIC(39, 0) NOT NULL CHECK (amount > 0),
  -- Highest cumulative commitment after this request, base units.
  cumulative_amount NUMERIC(39, 0) NOT NULL CHECK (cumulative_amount >= amount),
  resource TEXT NOT NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mpp_session_payments_channel
  ON safetrust.mpp_session_payments (channel_address, paid_at);
