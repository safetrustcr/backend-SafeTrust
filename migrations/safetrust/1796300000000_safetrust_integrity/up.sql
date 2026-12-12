-- Normalizes the safetrust tenant and closes integrity gaps:
--   1. drops escrow_pending_approvals and get_approximate_coordinates, which
--      nothing uses;
--   2. drops the booking columns of trustless_work_escrows, which copy what
--      safetrust.reservations already holds and are never written;
--   3. keeps updated_at current on every table that has it, with one trigger
--      function instead of six copies;
--   4. moves the trigger functions out of `public` into safetrust, with a
--      pinned search_path and no PUBLIC execute;
--   5. requires an owner on apartments and the links of bids;
--   6. links escrow verification events to their escrow and reservation;
--   7. drops indexes that a unique constraint already provides.
-- Stops, without changing anything, if a step would lose data.

-- Lock the tables that lose data before checking them, so no other session can
-- write a row between the check and the drop. ACCESS EXCLUSIVE is what the
-- drops take anyway; taking it first avoids a lock upgrade, which can deadlock.
-- The locks are held until this migration's transaction ends.
LOCK TABLE safetrust.escrow_pending_approvals, safetrust.trustless_work_escrows
    IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
    problems text[] := ARRAY[]::text[];
BEGIN
    IF EXISTS (SELECT 1 FROM safetrust.escrow_pending_approvals) THEN
        problems := array_append(problems, 'escrow_pending_approvals has rows');
    END IF;
    IF EXISTS (
        SELECT 1 FROM safetrust.trustless_work_escrows
        WHERE booking_id IS NOT NULL OR room_id IS NOT NULL OR hotel_id IS NOT NULL
           OR check_in_date IS NOT NULL OR check_out_date IS NOT NULL
           OR booking_created_at IS NOT NULL OR booking_metadata IS NOT NULL
    ) THEN
        problems := array_append(problems, 'trustless_work_escrows has booking_* / room_id / hotel_id / check_*_date data');
    END IF;
    IF EXISTS (SELECT 1 FROM safetrust.apartments WHERE owner_id IS NULL) THEN
        problems := array_append(problems, 'apartments without owner_id');
    END IF;
    IF EXISTS (SELECT 1 FROM safetrust.bid_requests WHERE apartment_id IS NULL OR bidder_id IS NULL) THEN
        problems := array_append(problems, 'bid_requests without apartment_id or bidder_id');
    END IF;
    IF EXISTS (SELECT 1 FROM safetrust.bid_status_histories WHERE bid_request_id IS NULL) THEN
        problems := array_append(problems, 'bid_status_histories without bid_request_id');
    END IF;

    IF cardinality(problems) > 0 THEN
        RAISE EXCEPTION 'Fix these safetrust rows before migrating: %', array_to_string(problems, '; ');
    END IF;
END
$$;

-- 1. Unused objects. The approvals table's Hasura event trigger called a
--    webhook route that does not exist.
DROP TABLE safetrust.escrow_pending_approvals;
DROP FUNCTION public.update_escrow_pending_approvals_updated_at();
DROP FUNCTION public.get_approximate_coordinates(double precision, double precision, integer);

-- 2. Booking data lives in safetrust.reservations (reservations.escrow_id).
--    Their indexes go with the columns.
ALTER TABLE safetrust.trustless_work_escrows
    DROP COLUMN booking_id,
    DROP COLUMN room_id,
    DROP COLUMN hotel_id,
    DROP COLUMN check_in_date,
    DROP COLUMN check_out_date,
    DROP COLUMN booking_created_at,
    DROP COLUMN booking_metadata;

-- 3. One updated_at function for every table that has the column.
CREATE OR REPLACE FUNCTION safetrust.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = safetrust, public
AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION safetrust.set_updated_at() FROM PUBLIC;

DROP TRIGGER update_apartments_updated_at ON safetrust.apartments;
DROP TRIGGER update_bid_requests_updated_at ON safetrust.bid_requests;
DROP TRIGGER trg_escrow_claims_updated_at ON safetrust.escrow_claims;
DROP TRIGGER escrow_transactions_set_updated_at ON safetrust.escrow_transactions;
DROP TRIGGER update_pricing_overrides_updated_at ON safetrust.pricing_overrides;
DROP TRIGGER trustless_work_escrows_set_updated_at ON safetrust.trustless_work_escrows;

DROP FUNCTION public.update_updated_at_column();
DROP FUNCTION public.set_escrow_transactions_updated_at();
DROP FUNCTION public.update_pricing_overrides_updated_at();
DROP FUNCTION public.set_trustless_work_escrows_updated_at();
DROP FUNCTION safetrust.set_escrow_claims_updated_at();

DO $$
DECLARE
    t text;
BEGIN
    FOR t IN
        SELECT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables tb
          ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
        WHERE c.table_schema = 'safetrust'
          AND c.column_name = 'updated_at'
          AND tb.table_type = 'BASE TABLE'
        ORDER BY c.table_name
    LOOP
        EXECUTE format(
            'CREATE TRIGGER set_updated_at BEFORE UPDATE ON safetrust.%I
             FOR EACH ROW EXECUTE FUNCTION safetrust.set_updated_at()', t);
    END LOOP;
END
$$;

-- 4. The bid trigger functions belong to the tenant schema.
ALTER FUNCTION public.check_active_bids() SET SCHEMA safetrust;
ALTER FUNCTION safetrust.check_active_bids() SET search_path = safetrust, public;
REVOKE EXECUTE ON FUNCTION safetrust.check_active_bids() FROM PUBLIC;
ALTER FUNCTION public.record_bid_status_change() SET SCHEMA safetrust;
ALTER FUNCTION safetrust.record_bid_status_change() SET search_path = safetrust, public;
REVOKE EXECUTE ON FUNCTION safetrust.record_bid_status_change() FROM PUBLIC;

-- 5. A listing has an owner, and a bid belongs to a listing and a bidder.
ALTER TABLE safetrust.apartments ALTER COLUMN owner_id SET NOT NULL;
ALTER TABLE safetrust.bid_requests
    ALTER COLUMN apartment_id SET NOT NULL,
    ALTER COLUMN bidder_id SET NOT NULL;
ALTER TABLE safetrust.bid_status_histories ALTER COLUMN bid_request_id SET NOT NULL;

-- 6. Verification events are an audit log: they outlive their escrow or
--    reservation, so the links are cleared rather than the event deleted.
--    Added NOT VALID: new writes are checked at once, but existing rows are not
--    scanned while this transaction holds its locks.
--    `1796300000001_validate_escrow_verification_events_fkeys` checks them in
--    its own transaction.
ALTER TABLE safetrust.escrow_verification_events
    ADD CONSTRAINT escrow_verification_events_escrow_id_fkey
        FOREIGN KEY (escrow_id) REFERENCES safetrust.trustless_work_escrows (id) ON DELETE SET NULL
        NOT VALID,
    ADD CONSTRAINT escrow_verification_events_reservation_id_fkey
        FOREIGN KEY (reservation_id) REFERENCES safetrust.reservations (id) ON DELETE SET NULL
        NOT VALID;

-- 7. Each of these duplicates the index behind a unique constraint that
--    starts with the same column(s).
DROP INDEX safetrust.idx_users_email;                 -- users_email_unique (email)
DROP INDEX safetrust.idx_roles_name;                  -- roles_name_key (name)
DROP INDEX safetrust.idx_reservations_escrow_id;      -- reservations_escrow_id_key (escrow_id)
DROP INDEX safetrust.idx_user_roles_user_id;          -- (user_id, role_id)
DROP INDEX safetrust.idx_milestones_escrow_id;        -- (escrow_id, milestone_id)
DROP INDEX safetrust.idx_conversations_apartment;     -- (apartment_id, host_id, guest_id)
DROP INDEX safetrust.idx_webhook_events_tenant;       -- (tenant_id, event_identity)
