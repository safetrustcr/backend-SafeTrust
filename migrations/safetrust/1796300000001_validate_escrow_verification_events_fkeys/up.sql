-- Second, separate transaction for the check that must not run under the
-- locks of `1796300000000_safetrust_integrity`: validate the two NOT VALID
-- foreign keys it added to escrow_verification_events. VALIDATE CONSTRAINT
-- takes SHARE UPDATE EXCLUSIVE on the events table and ROW SHARE on the
-- referenced tables, so inserts, updates and deletes keep running while it
-- scans.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM safetrust.escrow_verification_events v
        WHERE (v.escrow_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM safetrust.trustless_work_escrows e WHERE e.id = v.escrow_id))
           OR (v.reservation_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM safetrust.reservations r WHERE r.id = v.reservation_id))
    ) THEN
        RAISE EXCEPTION 'Fix these safetrust rows before migrating: escrow_verification_events pointing at a missing escrow or reservation';
    END IF;
END
$$;

ALTER TABLE safetrust.escrow_verification_events
    VALIDATE CONSTRAINT escrow_verification_events_escrow_id_fkey;
ALTER TABLE safetrust.escrow_verification_events
    VALIDATE CONSTRAINT escrow_verification_events_reservation_id_fkey;
