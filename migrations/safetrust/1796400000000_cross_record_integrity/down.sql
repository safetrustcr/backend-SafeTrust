DROP TRIGGER IF EXISTS trustless_work_escrows_check_reservation_parties ON safetrust.trustless_work_escrows;
DROP FUNCTION IF EXISTS safetrust.check_escrow_reservation_parties();
DROP TRIGGER IF EXISTS reservations_check_escrow_parties ON safetrust.reservations;
DROP FUNCTION IF EXISTS safetrust.check_reservation_escrow_parties();

ALTER TABLE safetrust.x402_settlements DROP CONSTRAINT IF EXISTS x402_settlements_reservation_hold_fkey;
ALTER TABLE safetrust.reservations DROP CONSTRAINT IF EXISTS reservations_id_booking_hold_key;
ALTER TABLE safetrust.reservations DROP CONSTRAINT IF EXISTS reservations_booking_hold_parties_fkey;
ALTER TABLE safetrust.booking_holds DROP CONSTRAINT IF EXISTS booking_holds_id_apartment_user_key;
