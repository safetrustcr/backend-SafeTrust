-- ============================================================================
-- Migration: MPP PostgreSQL store (replay protection) and settlements
-- Description: Durable backing for the Machine Payments Protocol Charge intent.
--
--   safetrust.mpp_store        key/value entries the MPP AtomicStore uses to
--                              remember which payment credentials were spent.
--                              Surviving a restart and being shared by every
--                              instance is the whole point: an in-memory store
--                              forgets used credentials on redeploy and lets two
--                              instances accept the same credential twice.
--
--   safetrust.mpp_settlements  permanent receipt per paid MPP request, written
--                              before the paid data is returned.
--
-- Amounts are NUMERIC, never floating point: USDC has 7 decimals and money must
-- not round through a binary float.
-- ============================================================================

-- The migration is applied on its own by mpp-store-ci.yml (no earlier migration
-- in the chain runs first), so make the schema resolvable if it is not there yet.
-- IF NOT EXISTS keeps the script idempotent and a no-op on real deployments.
CREATE SCHEMA IF NOT EXISTS safetrust;

-- ---------------------------------------------------------------------------
-- Replay-protection / MPP store entries
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS safetrust.mpp_store (
  -- Full key as handed to the store (already prefixed by the caller).
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- NULL means "never expires": credential markers that still protect against
  -- replay must be kept forever. Only rows with an expiry may be pruned.
  expires_at TIMESTAMPTZ,
  CONSTRAINT mpp_store_key_not_blank CHECK (char_length(btrim(key)) > 0)
);

COMMENT ON TABLE safetrust.mpp_store
  IS 'MPP AtomicStore entries. Deployed behind a row lock (advisory xact lock on the key) so read-modify-write is atomic across instances. Rows with expires_at IS NULL are permanent replay markers and must never be pruned.';

COMMENT ON COLUMN safetrust.mpp_store.expires_at
  IS 'When this entry may be discarded. NULL = permanent (still protects against replay).';

-- Supports the retention sweep without scanning permanent rows.
CREATE INDEX IF NOT EXISTS idx_mpp_store_expires_at
  ON safetrust.mpp_store (expires_at)
  WHERE expires_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Permanent settlement receipts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS safetrust.mpp_settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- MPP intent that was paid. Only 'charge' exists today; the column keeps the
  -- table usable for 'session' / 'subscription' without a migration.
  intent VARCHAR(32) NOT NULL DEFAULT 'charge',
  -- The MPP service that was paid for, e.g. 'webhook:escrow-status'.
  service VARCHAR(120) NOT NULL,
  -- Amount in USDC. NUMERIC(20, 7) matches Stellar's 7-decimal precision and
  -- keeps exact decimal arithmetic end to end.
  amount NUMERIC(20, 7) NOT NULL CHECK (amount >= 0),
  network VARCHAR(32) NOT NULL
    CHECK (network IN ('testnet', 'mainnet', 'futurenet')),
  payer_address TEXT NOT NULL,
  -- The on-chain hash. UNIQUE makes "record the same payment twice" a no-op
  -- instead of a duplicate receipt, which is what recovery relies on.
  tx_hash VARCHAR(64) NOT NULL UNIQUE,
  -- Store key of the replay marker this receipt belongs to, so a payment that
  -- settled on-chain but never got recorded can be reconciled back to the
  -- credential it spent.
  store_key TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'recorded'
    CHECK (status IN ('recorded', 'confirmed', 'failed', 'recovered')),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE safetrust.mpp_settlements
  IS 'Permanent MPP receipts. Written before the paid data is returned; tx_hash is unique so recording a payment again is idempotent.';

CREATE INDEX IF NOT EXISTS idx_mpp_settlements_recorded_at
  ON safetrust.mpp_settlements (recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_mpp_settlements_status
  ON safetrust.mpp_settlements (status, recorded_at)
  WHERE status IN ('recorded', 'recovered');

CREATE INDEX IF NOT EXISTS idx_mpp_settlements_payer
  ON safetrust.mpp_settlements (payer_address);

-- ---------------------------------------------------------------------------
-- Least-privilege role
--
-- The MPP service is deliberately not the webhook role: it may only touch the
-- two tables above, and it must not be reachable through Hasura. No metadata
-- tracking is added for these tables, and no grant is given to the `hasura`
-- role, so they stay invisible to GraphQL consumers.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mpp') THEN
    CREATE ROLE mpp LOGIN; -- security-reviewed: dedicated least-privilege role for the MPP service
    -- Ownership marker: the down migration only drops the role when this
    -- comment is present, so an externally provisioned `mpp` role survives a
    -- rollback.
    EXECUTE 'COMMENT ON ROLE mpp IS ''created by migration 1796700000000_mpp_postgres_store''';
  END IF;
END
$$;

ALTER ROLE mpp SET statement_timeout = '30s'; -- security-reviewed: bound server-side query time
ALTER ROLE mpp SET idle_in_transaction_session_timeout = '60s'; -- security-reviewed: abort idle-in-transaction sessions

GRANT USAGE ON SCHEMA safetrust TO mpp; -- security-reviewed: resolve SafeTrust tables, cannot create

-- Explicit table list: the MPP role gets nothing else in the schema, and has no
-- access to public, hotel_industry or the escrow tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE safetrust.mpp_store TO mpp; -- security-reviewed: MPP store is its working set
GRANT SELECT, INSERT, UPDATE ON TABLE safetrust.mpp_settlements TO mpp; -- security-reviewed: append receipts; DELETE deliberately withheld

-- Belt and braces: make sure nothing leaks to the wide-open default roles or to
-- Hasura, which is what would turn these tables into a GraphQL surface.
REVOKE ALL ON TABLE safetrust.mpp_store FROM PUBLIC;
REVOKE ALL ON TABLE safetrust.mpp_settlements FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hasura') THEN
    REVOKE ALL ON TABLE safetrust.mpp_store FROM hasura;
    REVOKE ALL ON TABLE safetrust.mpp_settlements FROM hasura;
  END IF;
END
$$;
