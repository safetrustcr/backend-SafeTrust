-- A validated constraint cannot be marked NOT VALID again, so both foreign keys
-- are re-created NOT VALID, as `1796300000000_safetrust_integrity` leaves them.
ALTER TABLE safetrust.escrow_verification_events
    DROP CONSTRAINT escrow_verification_events_escrow_id_fkey,
    ADD CONSTRAINT escrow_verification_events_escrow_id_fkey
        FOREIGN KEY (escrow_id) REFERENCES safetrust.trustless_work_escrows (id) ON DELETE SET NULL
        NOT VALID,
    DROP CONSTRAINT escrow_verification_events_reservation_id_fkey,
    ADD CONSTRAINT escrow_verification_events_reservation_id_fkey
        FOREIGN KEY (reservation_id) REFERENCES safetrust.reservations (id) ON DELETE SET NULL
        NOT VALID;
