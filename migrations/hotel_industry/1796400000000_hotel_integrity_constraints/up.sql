-- Closes the integrity gaps left after 1796200000000_hotel_integrity:
--   * every booking has a guest, and a booking's conversation is with that guest;
--   * escrow participants use one name per role, and the unused funding columns go;
--   * a pricing rule charges a valid amount;
--   * a room with upcoming bookings cannot be deleted (past bookings are kept).
-- Stops, without changing anything, when existing rows break these rules.

DO $$
DECLARE
    problems text[] := ARRAY[]::text[];
BEGIN
    IF EXISTS (SELECT 1 FROM hotel_industry.reservations WHERE guest_user_id IS NULL) THEN
        problems := array_append(problems, 'reservations without guest_user_id');
    END IF;
    IF EXISTS (
        SELECT 1
        FROM hotel_industry.conversations c
        JOIN hotel_industry.reservations r ON r.id = c.reservation_id
        WHERE c.guest_id IS DISTINCT FROM r.guest_user_id
    ) THEN
        problems := array_append(problems, 'conversations whose guest_id is not the booking''s guest');
    END IF;
    IF EXISTS (
        SELECT 1 FROM hotel_industry.escrow_transaction_users
        WHERE role IS NULL
           OR UPPER(role) NOT IN ('OWNER', 'HOST', 'RENTER', 'GUEST', 'WITNESS')
    ) THEN
        problems := array_append(problems, 'escrow participants without a known role');
    END IF;
    IF EXISTS (
        SELECT 1 FROM hotel_industry.escrow_transaction_users
        GROUP BY escrow_transaction_id, user_id,
                 CASE UPPER(role) WHEN 'HOST' THEN 'OWNER' WHEN 'GUEST' THEN 'RENTER' ELSE UPPER(role) END
        HAVING count(*) > 1
    ) THEN
        problems := array_append(problems, 'escrow participants listed as both HOST and OWNER, or GUEST and RENTER');
    END IF;
    IF EXISTS (
        SELECT 1 FROM hotel_industry.escrow_transaction_users
        WHERE funded_at IS NOT NULL OR UPPER(COALESCE(funding_status, 'PENDING')) <> 'PENDING'
    ) THEN
        problems := array_append(problems, 'escrow participants with funding data (funded_at, funding_status)');
    END IF;
    IF EXISTS (
        SELECT 1 FROM hotel_industry.pricing_rules
        WHERE COALESCE(base_amount, 0) < 0
           OR COALESCE(percentage, 0) NOT BETWEEN 0 AND 1
           OR (COALESCE(base_amount, 0) = 0 AND COALESCE(percentage, 0) = 0)
           OR COALESCE(min_amount, 0) < 0
           OR min_amount > max_amount
    ) THEN
        problems := array_append(problems, 'pricing rules with no amount or an invalid one');
    END IF;

    IF cardinality(problems) > 0 THEN
        RAISE EXCEPTION 'Fix these hotel rows before migrating: %', array_to_string(problems, '; ');
    END IF;
END
$$;

-- Every booking has a guest, and a conversation is always with that guest.
ALTER TABLE hotel_industry.reservations
    ALTER COLUMN guest_user_id SET NOT NULL,
    ADD CONSTRAINT reservations_id_guest_key UNIQUE (id, guest_user_id);

ALTER TABLE hotel_industry.conversations
    ADD CONSTRAINT conversations_reservation_guest_fkey
    FOREIGN KEY (reservation_id, guest_id)
    REFERENCES hotel_industry.reservations (id, guest_user_id)
    ON UPDATE CASCADE ON DELETE CASCADE;

-- One name per role: HOST is OWNER and GUEST is RENTER.
UPDATE hotel_industry.escrow_transaction_users
SET role = CASE UPPER(role) WHEN 'HOST' THEN 'OWNER' WHEN 'GUEST' THEN 'RENTER' ELSE UPPER(role) END
WHERE role IS DISTINCT FROM CASE UPPER(role) WHEN 'HOST' THEN 'OWNER' WHEN 'GUEST' THEN 'RENTER' ELSE UPPER(role) END;

ALTER TABLE hotel_industry.escrow_transaction_users
    DROP CONSTRAINT escrow_transaction_users_role_check,
    ALTER COLUMN role SET NOT NULL,
    ADD CONSTRAINT escrow_transaction_users_role_check
        CHECK (role IN ('OWNER', 'RENTER', 'WITNESS'));

-- Funding is recorded on the escrow itself (escrow_transactions.escrow_status);
-- these per-participant copies were never written.
DROP INDEX IF EXISTS hotel_industry.idx_hotel_escrow_tx_users_funding_status;
ALTER TABLE hotel_industry.escrow_transaction_users
    DROP CONSTRAINT IF EXISTS escrow_transaction_users_funding_status_check,
    DROP COLUMN funding_status,
    DROP COLUMN funded_at;

-- A rule charges a fixed amount, a percentage (0 to 1), or both.
ALTER TABLE hotel_industry.pricing_rules
    ADD CONSTRAINT pricing_rules_amounts_check CHECK (
        COALESCE(base_amount, 0) >= 0
        AND COALESCE(percentage, 0) BETWEEN 0 AND 1
        AND (COALESCE(base_amount, 0) > 0 OR COALESCE(percentage, 0) > 0)
        AND COALESCE(min_amount, 0) >= 0
        AND (min_amount IS NULL OR max_amount IS NULL OR min_amount <= max_amount)
    );

-- Deleting a room (or its hotel) keeps past bookings with room_id cleared, but
-- must not silently drop a stay that has not happened yet.
CREATE OR REPLACE FUNCTION hotel_industry.prevent_deleting_booked_room()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = hotel_industry, public
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM hotel_industry.reservations
        WHERE room_id = OLD.id
          AND reservation_status IN ('PENDING', 'CONFIRMED')
          AND check_out > now()
    ) THEN
        RAISE EXCEPTION 'Room % has upcoming bookings: cancel them first, or set is_active = false', OLD.room_number
            USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
END;
$$;

REVOKE EXECUTE ON FUNCTION hotel_industry.prevent_deleting_booked_room() FROM PUBLIC;

CREATE TRIGGER rooms_prevent_deleting_booked
    BEFORE DELETE ON hotel_industry.rooms
    FOR EACH ROW EXECUTE FUNCTION hotel_industry.prevent_deleting_booked_room();
