-- Restore the table as 1794000000001 + 1794000000002 left it.
ALTER TABLE safetrust.x402_settlements
  DROP CONSTRAINT IF EXISTS x402_settlements_purpose_check;

ALTER TABLE safetrust.x402_settlements
  DROP COLUMN IF EXISTS protocol,
  DROP COLUMN IF EXISTS tenant_id,
  DROP COLUMN IF EXISTS user_id;
