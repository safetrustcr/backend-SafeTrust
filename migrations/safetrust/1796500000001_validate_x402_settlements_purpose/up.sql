-- Validate the NOT VALID purpose check installed by the previous migration.
-- VALIDATE CONSTRAINT takes only SHARE UPDATE EXCLUSIVE, so settlements keep
-- being written while existing rows are checked.
ALTER TABLE safetrust.x402_settlements
  VALIDATE CONSTRAINT x402_settlements_purpose_check;
