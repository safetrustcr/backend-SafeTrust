-- Link a confirmation retry back to the agent approval claimed for it, so a
-- proven on-ledger failure can hand the claim back (and an unknown outcome can
-- deliberately leave it spent).

ALTER TABLE safetrust.escrow_confirmation_retries
  ADD COLUMN IF NOT EXISTS approval_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_escrow_confirmation_retries_approval'
  ) THEN
    ALTER TABLE safetrust.escrow_confirmation_retries
      ADD CONSTRAINT fk_escrow_confirmation_retries_approval
      FOREIGN KEY (approval_id)
      REFERENCES safetrust.agent_approval_requests (id)
      ON DELETE SET NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_escrow_confirmation_retries_approval
  ON safetrust.escrow_confirmation_retries (approval_id)
  WHERE approval_id IS NOT NULL;

COMMENT ON COLUMN safetrust.escrow_confirmation_retries.approval_id IS
  'Agent approval claimed for this submission; released only after the ledger proves the transaction failed.';
