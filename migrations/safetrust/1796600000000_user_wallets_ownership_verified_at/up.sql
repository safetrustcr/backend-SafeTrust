ALTER TABLE safetrust.user_wallets
  ADD COLUMN IF NOT EXISTS ownership_verified_at TIMESTAMPTZ;

COMMENT ON COLUMN safetrust.user_wallets.ownership_verified_at IS
  'Timestamp when wallet ownership was proved via signed challenge; NULL for unverified sync-wallet rows.';
