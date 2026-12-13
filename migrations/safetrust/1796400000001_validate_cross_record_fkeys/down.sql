-- A validated constraint cannot be marked NOT VALID again, so both foreign keys
-- are re-created NOT VALID, as `1796400000000_cross_record_integrity` leaves them.
ALTER TABLE safetrust.reservations
    DROP CONSTRAINT reservations_booking_hold_parties_fkey,
    ADD CONSTRAINT reservations_booking_hold_parties_fkey
        FOREIGN KEY (booking_hold_id, apartment_id, guest_id)
        REFERENCES safetrust.booking_holds (id, apartment_id, user_id)
        ON DELETE RESTRICT
        NOT VALID;
ALTER TABLE safetrust.x402_settlements
    DROP CONSTRAINT x402_settlements_reservation_hold_fkey,
    ADD CONSTRAINT x402_settlements_reservation_hold_fkey
        FOREIGN KEY (reservation_id, hold_id)
        REFERENCES safetrust.reservations (id, booking_hold_id)
        ON DELETE SET NULL (reservation_id)
        NOT VALID;
