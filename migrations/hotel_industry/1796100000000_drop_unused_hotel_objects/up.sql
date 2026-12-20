-- Removes hotel objects that no webhook query or Hasura metadata uses.
-- Refuses to run if any of them holds data, so nothing is lost silently.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM hotel_industry.escrow_transactions_archive)
     OR EXISTS (SELECT 1 FROM hotel_industry.escrow_api_calls)
     OR EXISTS (
       SELECT 1 FROM hotel_industry.reservations
       WHERE reservation_id IS NOT NULL AND reservation_id <> id
     ) THEN
    RAISE EXCEPTION 'Hotel objects about to be dropped contain data: back it up or move it first';
  END IF;
END;
$$;

DROP TABLE hotel_industry.escrow_transactions_archive;
DROP TABLE hotel_industry.escrow_api_calls;

-- A second ID that is empty or repeats reservations.id.
ALTER TABLE hotel_industry.reservations DROP COLUMN reservation_id;

-- Each repeats the leading column of a UNIQUE constraint's index.
DROP INDEX IF EXISTS hotel_industry.idx_hotel_users_email;
DROP INDEX IF EXISTS hotel_industry.idx_hotel_users_wallets_wallet_address;
DROP INDEX IF EXISTS hotel_industry.idx_room_types_name;
DROP INDEX IF EXISTS hotel_industry.idx_rooms_hotel_id;
DROP INDEX IF EXISTS hotel_industry.idx_hotel_conversations_reservation;
DROP INDEX IF EXISTS hotel_industry.idx_hotel_escrow_tx_users_tx_id;

-- users had its own copy of update_updated_at_column().
DROP TRIGGER update_hotel_users_updated_at ON hotel_industry.users;
DROP FUNCTION hotel_industry.update_users_updated_at();
CREATE TRIGGER update_hotel_users_updated_at
  BEFORE UPDATE ON hotel_industry.users
  FOR EACH ROW EXECUTE FUNCTION hotel_industry.update_updated_at_column();
