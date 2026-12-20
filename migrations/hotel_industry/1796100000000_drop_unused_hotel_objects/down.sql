DROP TRIGGER IF EXISTS update_hotel_users_updated_at ON hotel_industry.users;
CREATE FUNCTION hotel_industry.update_users_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = hotel_industry, public
AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;
REVOKE ALL PRIVILEGES ON FUNCTION hotel_industry.update_users_updated_at() FROM PUBLIC;
CREATE TRIGGER update_hotel_users_updated_at
  BEFORE UPDATE ON hotel_industry.users
  FOR EACH ROW EXECUTE FUNCTION hotel_industry.update_users_updated_at();

CREATE INDEX IF NOT EXISTS idx_hotel_escrow_tx_users_tx_id
  ON hotel_industry.escrow_transaction_users (escrow_transaction_id);
CREATE INDEX IF NOT EXISTS idx_hotel_conversations_reservation
  ON hotel_industry.conversations (reservation_id);
CREATE INDEX IF NOT EXISTS idx_rooms_hotel_id ON hotel_industry.rooms (hotel_id);
CREATE INDEX IF NOT EXISTS idx_room_types_name ON hotel_industry.room_types (name);
CREATE INDEX IF NOT EXISTS idx_hotel_users_wallets_wallet_address
  ON hotel_industry.users_wallets (wallet_address);
CREATE INDEX IF NOT EXISTS idx_hotel_users_email ON hotel_industry.users (email);

ALTER TABLE hotel_industry.reservations ADD COLUMN IF NOT EXISTS reservation_id UUID;

CREATE TABLE IF NOT EXISTS hotel_industry.escrow_api_calls (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    escrow_transaction_id UUID NOT NULL
        REFERENCES hotel_industry.escrow_transactions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    http_status_code INTEGER,
    request jsonb,
    response jsonb,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
    CONSTRAINT escrow_api_calls_kind_check CHECK (kind IN ('escrow', 'fund')),
    CONSTRAINT escrow_api_calls_http_check CHECK (
        http_status_code IS NULL OR (http_status_code BETWEEN 100 AND 999)
    )
);
CREATE INDEX IF NOT EXISTS escrow_api_calls_escrow_transaction_id_idx
    ON hotel_industry.escrow_api_calls (escrow_transaction_id);

CREATE TABLE IF NOT EXISTS hotel_industry.escrow_transactions_archive (
    LIKE hotel_industry.escrow_transactions
);
