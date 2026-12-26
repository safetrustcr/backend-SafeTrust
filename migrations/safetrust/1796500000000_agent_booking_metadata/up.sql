ALTER TABLE safetrust.booking_holds
  ADD COLUMN created_via VARCHAR(10) NOT NULL DEFAULT 'web'
    CHECK (created_via IN ('web', 'agent')),
  ADD COLUMN agent_wallet TEXT;

ALTER TABLE safetrust.reservations
  ADD COLUMN created_via VARCHAR(10) NOT NULL DEFAULT 'web'
    CHECK (created_via IN ('web', 'agent')),
  ADD COLUMN agent_wallet TEXT;

COMMENT ON COLUMN safetrust.booking_holds.created_via IS
  'Authenticated origin of the hold: web session or verified agent session.';
COMMENT ON COLUMN safetrust.booking_holds.agent_wallet IS
  'Verified agent wallet for agent-created holds; NULL for web-created holds.';
COMMENT ON COLUMN safetrust.reservations.created_via IS
  'Authenticated origin of the reservation: web session or verified agent session.';
COMMENT ON COLUMN safetrust.reservations.agent_wallet IS
  'Verified agent wallet for agent-created reservations; NULL for web-created reservations.';
