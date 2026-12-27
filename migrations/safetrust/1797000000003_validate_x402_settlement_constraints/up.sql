-- Link every x402 settlement to the user and tenant it was paid for (4/4):
-- validate the NOT VALID checks installed by 1797000000000.
-- VALIDATE CONSTRAINT takes only SHARE UPDATE EXCLUSIVE, so settlements keep
-- being written while existing rows are checked.
ALTER TABLE safetrust.x402_settlements
  VALIDATE CONSTRAINT x402_settlements_protocol_check;
ALTER TABLE safetrust.x402_settlements
  VALIDATE CONSTRAINT x402_settlements_purpose_check;
