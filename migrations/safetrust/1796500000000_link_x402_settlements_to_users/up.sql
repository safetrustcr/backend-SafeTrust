-- ============================================================================
-- Migration: Link every x402 settlement to the user it was paid for
-- Description: x402_settlements records each fee but not whom it was paid for,
--              so a person cannot be shown what their assistant spent. Add the
--              user and tenant to every settlement, and the protocol that
--              produced it so MPP receipts can share the same ledger shape.
--
--              reservation_id already exists (1794000000002) and is bound by
--              bindSettlementToReservation after the reservation is created,
--              so it is not added again here.
--
--              Only the safetrust tenant has this table; hotel_industry has no
--              x402 settlements, so there is nothing to migrate for it.
-- ============================================================================

ALTER TABLE safetrust.x402_settlements
  -- NULL for public paid routes (no session) and for rows that predate this
  -- migration and could not be backfilled. SET NULL keeps the receipt (money
  -- moved) if the user is later deleted.
  ADD COLUMN IF NOT EXISTS user_id TEXT REFERENCES safetrust.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS protocol VARCHAR(10) NOT NULL DEFAULT 'x402'
    CONSTRAINT x402_settlements_protocol_check CHECK (protocol IN ('x402', 'mpp'));

-- Per-user spend listing: "what did this user's assistant pay, newest first".
CREATE INDEX IF NOT EXISTS idx_x402_settlements_user_id_created_at
  ON safetrust.x402_settlements (user_id, created_at DESC);

-- Backfill from the hold each fee bought. Rows without a hold (older booking
-- fees) stay NULL: nothing on them identifies the user.
UPDATE safetrust.x402_settlements AS s
   SET user_id = h.user_id,
       tenant_id = COALESCE(s.tenant_id, h.tenant_id)
  FROM safetrust.booking_holds AS h
 WHERE s.hold_id = h.id
   AND s.user_id IS NULL;

-- The purposes the code writes: 'booking_fee' (POST /api/v1/bookings) and
-- 'hold_fee' (POST /api/v1/bookings/hold) today, plus 'property_check', 'hold'
-- and 'service' for the paid property and service routes. Added NOT VALID so
-- the ADD does not scan the table under a long lock; the next migration
-- validates it.
ALTER TABLE safetrust.x402_settlements
  ADD CONSTRAINT x402_settlements_purpose_check
  CHECK (purpose IN ('property_check', 'hold', 'hold_fee', 'booking_fee', 'service'))
  NOT VALID;

COMMENT ON COLUMN safetrust.x402_settlements.user_id
  IS 'User this fee was paid for (session uid); NULL for public paid routes and unattributable legacy rows.';
COMMENT ON COLUMN safetrust.x402_settlements.tenant_id
  IS 'Tenant of the session that paid; NULL for public paid routes.';
COMMENT ON COLUMN safetrust.x402_settlements.protocol
  IS 'Payment protocol that produced this settlement: x402 or mpp.';
