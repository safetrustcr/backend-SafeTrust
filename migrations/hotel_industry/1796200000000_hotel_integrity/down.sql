-- The status, chain and primary wallet clean-ups are data fixes and are not undone.
DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'room_types', 'rooms', 'reservations', 'escrow_transactions',
    'escrow_transaction_users', 'users_wallets', 'conversations'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS update_updated_at ON hotel_industry.%I', table_name);
  END LOOP;
END;
$$;

ALTER TABLE hotel_industry.conversations
  DROP CONSTRAINT IF EXISTS conversations_escrow_transaction_id_fkey;

DROP INDEX IF EXISTS hotel_industry.users_wallets_one_primary;
CREATE INDEX IF NOT EXISTS idx_hotel_users_wallets_is_primary
  ON hotel_industry.users_wallets (is_primary);
ALTER TABLE hotel_industry.users_wallets
  DROP CONSTRAINT IF EXISTS users_wallets_chain_type_check,
  ALTER COLUMN is_primary DROP NOT NULL;

DROP INDEX IF EXISTS hotel_industry.hotel_users_firebase_uid_key;
CREATE INDEX IF NOT EXISTS idx_hotel_users_firebase_uid
  ON hotel_industry.users (firebase_uid) WHERE firebase_uid IS NOT NULL;

ALTER TABLE hotel_industry.escrow_transactions
  DROP CONSTRAINT IF EXISTS escrow_transactions_escrow_status_check,
  ADD CONSTRAINT escrow_transactions_escrow_status_check CHECK (
    escrow_status IS NULL OR lower(escrow_status) IN (
      'pending', 'funded', 'released', 'refunded', 'cancelled', 'failed'
    )
  ),
  ALTER COLUMN escrow_status DROP NOT NULL,
  ALTER COLUMN escrow_status SET DEFAULT 'PENDING';

ALTER TABLE hotel_industry.reservations
  DROP CONSTRAINT IF EXISTS reservations_room_date_overlap,
  DROP CONSTRAINT IF EXISTS reservations_status_check,
  DROP CONSTRAINT IF EXISTS reservations_total_amount_check,
  DROP CONSTRAINT IF EXISTS reservations_capacity_check,
  DROP CONSTRAINT IF EXISTS reservations_dates_check,
  ALTER COLUMN reservation_status DROP NOT NULL,
  ALTER COLUMN total_amount       DROP NOT NULL,
  ALTER COLUMN capacity           DROP NOT NULL,
  ALTER COLUMN check_out          DROP NOT NULL,
  ALTER COLUMN check_in           DROP NOT NULL,
  ALTER COLUMN wallet_address     DROP NOT NULL;

DROP INDEX IF EXISTS hotel_industry.idx_hotel_reservation_guest;
ALTER TABLE hotel_industry.reservations DROP COLUMN IF EXISTS guest_user_id;
