DROP INDEX IF EXISTS safetrust.idx_x402_settlements_proof_hash_user;

ALTER TABLE safetrust.x402_settlements
  DROP COLUMN IF EXISTS proof_hash,
  DROP COLUMN IF EXISTS user_id;
