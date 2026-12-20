DROP TRIGGER IF EXISTS rooms_prevent_deleting_booked ON hotel_industry.rooms;
DROP FUNCTION IF EXISTS hotel_industry.prevent_deleting_booked_room();

ALTER TABLE hotel_industry.pricing_rules
    DROP CONSTRAINT IF EXISTS pricing_rules_amounts_check;

ALTER TABLE hotel_industry.escrow_transaction_users
    ADD COLUMN IF NOT EXISTS funded_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS funding_status VARCHAR(20) DEFAULT 'PENDING',
    ADD CONSTRAINT escrow_transaction_users_funding_status_check CHECK (
        funding_status IS NULL
        OR UPPER(funding_status) IN ('PENDING', 'PARTIAL', 'FUNDED', 'FAILED', 'REFUNDED')
    );
CREATE INDEX IF NOT EXISTS idx_hotel_escrow_tx_users_funding_status
    ON hotel_industry.escrow_transaction_users (funding_status);

ALTER TABLE hotel_industry.escrow_transaction_users
    DROP CONSTRAINT IF EXISTS escrow_transaction_users_role_check,
    ALTER COLUMN role DROP NOT NULL,
    ADD CONSTRAINT escrow_transaction_users_role_check
        CHECK (UPPER(role) IN ('OWNER', 'HOST', 'RENTER', 'GUEST', 'WITNESS'));

ALTER TABLE hotel_industry.conversations
    DROP CONSTRAINT IF EXISTS conversations_reservation_guest_fkey;

ALTER TABLE hotel_industry.reservations
    DROP CONSTRAINT IF EXISTS reservations_id_guest_key,
    ALTER COLUMN guest_user_id DROP NOT NULL;
