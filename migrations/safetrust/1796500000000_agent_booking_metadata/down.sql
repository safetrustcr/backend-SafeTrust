ALTER TABLE safetrust.reservations
  DROP COLUMN IF EXISTS agent_wallet,
  DROP COLUMN IF EXISTS created_via;

ALTER TABLE safetrust.booking_holds
  DROP COLUMN IF EXISTS agent_wallet,
  DROP COLUMN IF EXISTS created_via;
