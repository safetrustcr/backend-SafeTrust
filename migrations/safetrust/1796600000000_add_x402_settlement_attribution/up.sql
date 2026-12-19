-- ============================================================================
-- Migration: Link every x402 settlement to the user it was paid for (1/4)
-- Description: x402_settlements records each fee but not whom it was paid for,
--              so a person cannot be shown what their assistant spent. Add the
--              user and tenant to every settlement, and the protocol that
--              produced it so MPP receipts can share the same ledger shape.
--
--              This migration only changes the schema, so the lock the ALTER
--              TABLE takes is released as soon as it commits. `hasura migrate
--              apply` runs each migration in one transaction, so the bulk work
--              is split out: the backfill is 1796600000001, the index is
--              1796600000002 and the purpose-check validation is
--              1796600000003.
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

-- The purposes the code writes: 'booking_fee' (POST /api/v1/bookings) and
-- 'hold_fee' (POST /api/v1/bookings/hold) today, plus 'property_check', 'hold'
-- and 'service' for the paid property and service routes. Added NOT VALID so
-- existing rows are not scanned under this lock; 1796600000003 validates it.
ALTER TABLE safetrust.x402_settlements
  ADD CONSTRAINT x402_settlements_purpose_check
  CHECK (purpose IN ('property_check', 'hold', 'hold_fee', 'booking_fee', 'service'))
  NOT VALID;

COMMENT ON COLUMN safetrust.x402_settlements.user_id
  IS 'User this fee was paid for (canonical users.id of the session); NULL for public paid routes and unattributable legacy rows.';
COMMENT ON COLUMN safetrust.x402_settlements.tenant_id
  IS 'Tenant of the session that paid; NULL for public paid routes.';
COMMENT ON COLUMN safetrust.x402_settlements.protocol
  IS 'Payment protocol that produced this settlement: x402 or mpp.';
