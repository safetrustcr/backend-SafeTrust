-- Record who paid an x402 fee and the hash of the payment proof, so a caller
-- can read the settlement status of their own fee by the proof they sent
-- (GET /api/v1/payments/settlements/:proof_hash). An agent only knows the proof
-- it signed, not the server's idempotency key, which also hashes the amount.
-- Rows written before this migration keep NULL owner and hash, and are never
-- returned by that endpoint.

ALTER TABLE safetrust.x402_settlements
  ADD COLUMN IF NOT EXISTS user_id TEXT REFERENCES safetrust.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS proof_hash VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_x402_settlements_proof_hash_user
  ON safetrust.x402_settlements (proof_hash, user_id)
  WHERE proof_hash IS NOT NULL;

COMMENT ON COLUMN safetrust.x402_settlements.user_id
  IS 'User whose request settled this fee; only that user may read its status.';
COMMENT ON COLUMN safetrust.x402_settlements.proof_hash
  IS 'Hex SHA-256 of the raw payment header (PAYMENT-SIGNATURE or X-Payment).';
