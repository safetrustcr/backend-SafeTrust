-- ============================================================================
-- Migration: Link every x402 settlement to the user and tenant it was paid for (1/4)
-- Description: x402_settlements already records the paying user (user_id, from
--              1796600000000_x402_settlement_owner, FK to users with ON DELETE
--              SET NULL). This adds the tenant of that session and the payment
--              protocol, so each fee names the user, tenant and (once the
--              reservation exists) reservation it was paid for.
--
--              This migration only changes the schema, so the lock the ALTER
--              TABLE takes is released as soon as it commits. `hasura migrate
--              apply` runs each migration in one transaction, so the bulk work
--              is split out: the backfill is 1797000000001, the index is
--              1797000000002 and the constraint validation is 1797000000003.
--              The protocol and purpose checks are added NOT VALID so existing
--              rows are not scanned under this lock.
--
--              user_id and reservation_id already exist and are not re-added;
--              reservation_id is bound by bindSettlementToReservation after the
--              reservation is created.
--
--              Only the safetrust tenant has this table; hotel_industry has no
--              x402 settlements, so there is nothing to migrate for it.
-- ============================================================================

ALTER TABLE safetrust.x402_settlements
  ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS protocol VARCHAR(10) NOT NULL DEFAULT 'x402';

-- The protocol default already gives every existing row a valid value, so the
-- check is added NOT VALID and validated by 1797000000003.
ALTER TABLE safetrust.x402_settlements
  ADD CONSTRAINT x402_settlements_protocol_check
  CHECK (protocol IN ('x402', 'mpp'))
  NOT VALID;

-- The purposes the code writes: 'booking_fee' (POST /api/v1/bookings) and
-- 'hold_fee' (POST /api/v1/bookings/hold) today, plus 'property_check', 'hold'
-- and 'service' for the paid property and service routes.
ALTER TABLE safetrust.x402_settlements
  ADD CONSTRAINT x402_settlements_purpose_check
  CHECK (purpose IN ('property_check', 'hold', 'hold_fee', 'booking_fee', 'service'))
  NOT VALID;

COMMENT ON COLUMN safetrust.x402_settlements.tenant_id
  IS 'Tenant of the session that paid; NULL for public paid routes.';
COMMENT ON COLUMN safetrust.x402_settlements.protocol
  IS 'Payment protocol that produced this settlement: x402 or mpp.';
