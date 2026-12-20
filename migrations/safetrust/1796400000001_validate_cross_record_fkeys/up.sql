-- Second, separate transaction: validate the NOT VALID foreign keys added by
-- `1796400000000_cross_record_integrity`. VALIDATE CONSTRAINT takes SHARE UPDATE
-- EXCLUSIVE on the checked table and ROW SHARE on the referenced one, so
-- inserts, updates and deletes keep running while it scans.
ALTER TABLE safetrust.reservations
    VALIDATE CONSTRAINT reservations_booking_hold_parties_fkey;
ALTER TABLE safetrust.x402_settlements
    VALIDATE CONSTRAINT x402_settlements_reservation_hold_fkey;
