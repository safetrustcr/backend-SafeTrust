-- The account that made the booking. Until now a booking only knew the wallet
-- that pays for it. Nullable: a wallet may have no hotel account.
ALTER TABLE hotel_industry.reservations
  ADD COLUMN IF NOT EXISTS guest_user_id UUID
  REFERENCES hotel_industry.users(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_hotel_reservation_guest
  ON hotel_industry.reservations (guest_user_id);

-- wallet_address is unique in users_wallets, so each booking has at most one match.
UPDATE hotel_industry.reservations AS reservation
SET guest_user_id = wallet.user_id
FROM hotel_industry.users_wallets AS wallet
WHERE wallet.wallet_address = reservation.wallet_address
  AND reservation.guest_user_id IS NULL;

-- A booking always has a payer, dates, guests and an amount. room_id stays
-- nullable: deleting a hotel keeps its bookings (ON DELETE SET NULL).
ALTER TABLE hotel_industry.reservations
  ALTER COLUMN wallet_address     SET NOT NULL,
  ALTER COLUMN check_in           SET NOT NULL,
  ALTER COLUMN check_out          SET NOT NULL,
  ALTER COLUMN capacity           SET NOT NULL,
  ALTER COLUMN total_amount       SET NOT NULL,
  ALTER COLUMN reservation_status SET NOT NULL,
  DROP CONSTRAINT IF EXISTS reservations_dates_check,
  DROP CONSTRAINT IF EXISTS reservations_capacity_check,
  DROP CONSTRAINT IF EXISTS reservations_total_amount_check,
  DROP CONSTRAINT IF EXISTS reservations_status_check,
  DROP CONSTRAINT IF EXISTS reservations_room_date_overlap,
  ADD CONSTRAINT reservations_dates_check CHECK (check_out > check_in),
  ADD CONSTRAINT reservations_capacity_check CHECK (capacity > 0),
  ADD CONSTRAINT reservations_total_amount_check CHECK (total_amount > 0),
  ADD CONSTRAINT reservations_status_check CHECK (reservation_status IN (
    'PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED', 'EXPIRED'
  )),
  -- Two bookings at the same moment can never hold the same room and dates.
  ADD CONSTRAINT reservations_room_date_overlap EXCLUDE USING GIST (
    room_id WITH =,
    tstzrange(check_in, check_out) WITH &&
  ) WHERE (reservation_status IN ('PENDING', 'CONFIRMED'));

-- One spelling per status instead of comparing with lower().
UPDATE hotel_industry.escrow_transactions
SET escrow_status = lower(COALESCE(escrow_status, 'pending'))
WHERE escrow_status IS NULL OR escrow_status <> lower(escrow_status);

ALTER TABLE hotel_industry.escrow_transactions
  ALTER COLUMN escrow_status SET DEFAULT 'pending',
  ALTER COLUMN escrow_status SET NOT NULL,
  DROP CONSTRAINT IF EXISTS escrow_transactions_escrow_status_check,
  ADD CONSTRAINT escrow_transactions_escrow_status_check CHECK (escrow_status IN (
    'pending', 'funded', 'released', 'refunded', 'cancelled', 'failed'
  ));

-- A Firebase account maps to one hotel user.
DROP INDEX IF EXISTS hotel_industry.idx_hotel_users_firebase_uid;
CREATE UNIQUE INDEX IF NOT EXISTS hotel_users_firebase_uid_key
  ON hotel_industry.users (firebase_uid);

-- Same spelling as safetrust.user_wallets, and one primary wallet per chain.
-- If several are marked primary, the newest stays.
UPDATE hotel_industry.users_wallets
SET chain_type = upper(chain_type),
    is_primary = COALESCE(is_primary, false)
WHERE chain_type <> upper(chain_type) OR is_primary IS NULL;

UPDATE hotel_industry.users_wallets AS wallet
SET is_primary = false
FROM (
  SELECT id, row_number() OVER (
    PARTITION BY user_id, chain_type ORDER BY updated_at DESC, id
  ) AS position
  FROM hotel_industry.users_wallets
  WHERE is_primary
) AS ranked
WHERE ranked.id = wallet.id AND ranked.position > 1;

ALTER TABLE hotel_industry.users_wallets
  ALTER COLUMN is_primary SET NOT NULL,
  DROP CONSTRAINT IF EXISTS users_wallets_chain_type_check,
  ADD CONSTRAINT users_wallets_chain_type_check CHECK (chain_type IN ('STELLAR'));

DROP INDEX IF EXISTS hotel_industry.idx_hotel_users_wallets_is_primary;
CREATE UNIQUE INDEX IF NOT EXISTS users_wallets_one_primary
  ON hotel_industry.users_wallets (user_id, chain_type)
  WHERE is_primary;

-- conversations.escrow_transaction_id was a bare UUID.
UPDATE hotel_industry.conversations AS conversation
SET escrow_transaction_id = NULL
WHERE escrow_transaction_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM hotel_industry.escrow_transactions AS escrow
    WHERE escrow.id = conversation.escrow_transaction_id
  );

ALTER TABLE hotel_industry.conversations
  DROP CONSTRAINT IF EXISTS conversations_escrow_transaction_id_fkey,
  ADD CONSTRAINT conversations_escrow_transaction_id_fkey
    FOREIGN KEY (escrow_transaction_id)
    REFERENCES hotel_industry.escrow_transactions(id) ON DELETE SET NULL;

-- These tables have updated_at, but nothing kept it current.
DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'room_types', 'rooms', 'reservations', 'escrow_transactions',
    'escrow_transaction_users', 'users_wallets', 'conversations'
  ] LOOP
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER update_updated_at BEFORE UPDATE ON hotel_industry.%I
       FOR EACH ROW EXECUTE FUNCTION hotel_industry.update_updated_at_column()',
      table_name
    );
  END LOOP;
END;
$$;
