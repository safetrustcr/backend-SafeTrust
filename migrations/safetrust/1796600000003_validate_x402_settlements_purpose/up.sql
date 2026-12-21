-- Link every x402 settlement to the user it was paid for (4/4): validate the
-- NOT VALID purpose check installed by 1796600000000.
-- VALIDATE CONSTRAINT takes only SHARE UPDATE EXCLUSIVE, so settlements keep
-- being written while existing rows are checked.
ALTER TABLE safetrust.x402_settlements
  VALIDATE CONSTRAINT x402_settlements_purpose_check;
