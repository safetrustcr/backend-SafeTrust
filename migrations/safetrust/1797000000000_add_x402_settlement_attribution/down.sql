-- Restore the table as 1796600000000_x402_settlement_owner left it. user_id
-- belongs to that migration and is kept.
ALTER TABLE safetrust.x402_settlements
  DROP CONSTRAINT IF EXISTS x402_settlements_purpose_check,
  DROP CONSTRAINT IF EXISTS x402_settlements_protocol_check;

ALTER TABLE safetrust.x402_settlements
  DROP COLUMN IF EXISTS protocol,
  DROP COLUMN IF EXISTS tenant_id;
