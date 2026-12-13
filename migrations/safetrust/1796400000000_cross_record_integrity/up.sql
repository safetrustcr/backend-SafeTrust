-- Makes linked rows agree with each other, not only exist:
--   1. a reservation made from a booking hold is for the hold's apartment, and
--      its guest is the person who placed the hold;
--   2. an x402 settlement bound to both a hold and a reservation names the
--      reservation made from that hold;
--   3. an escrow linked to a reservation is for the reservation's apartment and
--      guest, when the escrow records them (only escrows deployed by the
--      booking flow do, so this is a trigger rather than a foreign key).
-- The foreign keys are added NOT VALID: new writes are checked at once, and
-- `1796400000001_validate_cross_record_fkeys` checks existing rows in its own
-- transaction. Stops, without changing anything, if existing rows disagree.

-- Block writes (not reads) to every table involved before checking them, so no
-- row can change between the check and the moment the rules are in place; the
-- escrow rule has no later validation step to catch one. Every statement below
-- needs this lock or a weaker one, so no lock is upgraded mid-migration.
LOCK TABLE safetrust.reservations, safetrust.trustless_work_escrows,
           safetrust.booking_holds, safetrust.x402_settlements
    IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
    problems text[] := ARRAY[]::text[];
BEGIN
    IF EXISTS (
        SELECT 1 FROM safetrust.reservations r
        JOIN safetrust.booking_holds h ON h.id = r.booking_hold_id
        WHERE h.apartment_id IS DISTINCT FROM r.apartment_id
           OR h.user_id IS DISTINCT FROM r.guest_id
    ) THEN
        problems := array_append(problems, 'reservations whose booking hold is for another apartment or user');
    END IF;
    IF EXISTS (
        SELECT 1 FROM safetrust.x402_settlements s
        JOIN safetrust.reservations r ON r.id = s.reservation_id
        WHERE s.hold_id IS NOT NULL AND r.booking_hold_id IS DISTINCT FROM s.hold_id
    ) THEN
        problems := array_append(problems, 'x402_settlements whose reservation was not made from their hold');
    END IF;
    IF EXISTS (
        SELECT 1 FROM safetrust.reservations r
        JOIN safetrust.trustless_work_escrows e ON e.id = r.escrow_id
        WHERE (e.apartment_id IS NOT NULL AND e.apartment_id <> r.apartment_id)
           OR (e.guest_id IS NOT NULL AND e.guest_id <> r.guest_id)
    ) THEN
        problems := array_append(problems, 'reservations whose escrow is for another apartment or guest');
    END IF;

    IF cardinality(problems) > 0 THEN
        RAISE EXCEPTION 'Fix these safetrust rows before migrating: %', array_to_string(problems, '; ');
    END IF;
END
$$;

-- 1. Reservation ↔ booking hold. The unique index is the target the
--    three-column foreign key needs; id alone is already unique. A plain index,
--    not a UNIQUE constraint: adding a constraint would block reads too.
--    CREATE INDEX CONCURRENTLY is not possible here, because Hasura runs every
--    migration inside a transaction.
CREATE UNIQUE INDEX booking_holds_id_apartment_user_key
    ON safetrust.booking_holds (id, apartment_id, user_id);
ALTER TABLE safetrust.reservations
    ADD CONSTRAINT reservations_booking_hold_parties_fkey
        FOREIGN KEY (booking_hold_id, apartment_id, guest_id)
        REFERENCES safetrust.booking_holds (id, apartment_id, user_id)
        ON DELETE RESTRICT
        NOT VALID;

-- 2. Settlement ↔ reservation ↔ hold. Checked only when both links are set;
--    deleting the reservation clears reservation_id alone, as before.
CREATE UNIQUE INDEX reservations_id_booking_hold_key
    ON safetrust.reservations (id, booking_hold_id);
ALTER TABLE safetrust.x402_settlements
    ADD CONSTRAINT x402_settlements_reservation_hold_fkey
        FOREIGN KEY (reservation_id, hold_id)
        REFERENCES safetrust.reservations (id, booking_hold_id)
        ON DELETE SET NULL (reservation_id)
        NOT VALID;

-- 3. Reservation ↔ escrow. Escrows created by reconciliation or
--    /api/escrows/initialize have no apartment_id or guest_id, so a foreign key
--    would reject them; these triggers compare the values only when both are
--    set. Concurrent changes serialize on the escrow row: PostgreSQL locks the
--    row being updated before running a BEFORE UPDATE row trigger, so the
--    escrow trigger runs while holding the escrow row, and the reservation
--    trigger always locks that escrow row (FOR SHARE) before comparing. Whichever
--    transaction comes second waits for the first to commit, then compares
--    against the committed values.
CREATE OR REPLACE FUNCTION safetrust.check_reservation_escrow_parties()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    escrow_apartment uuid;
    escrow_guest     text;
BEGIN
    IF NEW.escrow_id IS NULL THEN
        RETURN NEW;
    END IF;
    SELECT e.apartment_id, e.guest_id INTO escrow_apartment, escrow_guest
      FROM safetrust.trustless_work_escrows e
     WHERE e.id = NEW.escrow_id
       FOR SHARE;
    IF (escrow_apartment IS NOT NULL AND escrow_apartment <> NEW.apartment_id)
       OR (escrow_guest IS NOT NULL AND escrow_guest <> NEW.guest_id) THEN
        RAISE EXCEPTION 'Escrow % is for another apartment or guest than reservation %', NEW.escrow_id, NEW.id
            USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END
$$;
REVOKE EXECUTE ON FUNCTION safetrust.check_reservation_escrow_parties() FROM PUBLIC;

CREATE TRIGGER reservations_check_escrow_parties
    BEFORE INSERT OR UPDATE OF escrow_id, apartment_id, guest_id ON safetrust.reservations
    FOR EACH ROW EXECUTE FUNCTION safetrust.check_reservation_escrow_parties();

CREATE OR REPLACE FUNCTION safetrust.check_escrow_reservation_parties()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM safetrust.reservations r
         WHERE r.escrow_id = NEW.id
           AND ((NEW.apartment_id IS NOT NULL AND NEW.apartment_id <> r.apartment_id)
                OR (NEW.guest_id IS NOT NULL AND NEW.guest_id <> r.guest_id))
    ) THEN
        RAISE EXCEPTION 'Escrow % is linked to a reservation for another apartment or guest', NEW.id
            USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
END
$$;
REVOKE EXECUTE ON FUNCTION safetrust.check_escrow_reservation_parties() FROM PUBLIC;

CREATE TRIGGER trustless_work_escrows_check_reservation_parties
    BEFORE UPDATE OF apartment_id, guest_id ON safetrust.trustless_work_escrows
    FOR EACH ROW EXECUTE FUNCTION safetrust.check_escrow_reservation_parties();
