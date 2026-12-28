DROP INDEX IF EXISTS safetrust.idx_escrow_confirmation_retries_approval;

ALTER TABLE safetrust.escrow_confirmation_retries
  DROP CONSTRAINT IF EXISTS fk_escrow_confirmation_retries_approval;

ALTER TABLE safetrust.escrow_confirmation_retries
  DROP COLUMN IF EXISTS approval_id;
