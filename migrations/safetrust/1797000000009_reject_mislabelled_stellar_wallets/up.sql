-- Issue #923: /api/auth/sync-wallet used to accept a Stellar address without a
-- signature when it was labelled ETH or BSC. Addresses are unique, so such a row
-- locks the real owner out of wallet sign-in.

-- Ownership was proven: keep the wallet and correct its chain.
UPDATE safetrust.user_wallets
SET chain_type = 'STELLAR', updated_at = NOW()
WHERE chain_type <> 'STELLAR'
  AND ownership_verified_at IS NOT NULL
  AND wallet_address ~ '^[GC][A-Z2-7]{55}$';

-- Never proven, and not a valid ETH or BSC address: release it. The owner can
-- link it again with a signature. Rows labelled STELLAR are left alone.
DELETE FROM safetrust.user_wallets
WHERE chain_type <> 'STELLAR'
  AND ownership_verified_at IS NULL
  AND wallet_address ~ '^[GC][A-Z2-7]{55}$';

ALTER TABLE safetrust.user_wallets
  DROP CONSTRAINT IF EXISTS user_wallets_stellar_address_chain;
ALTER TABLE safetrust.user_wallets
  ADD CONSTRAINT user_wallets_stellar_address_chain
  CHECK (chain_type = 'STELLAR' OR wallet_address !~ '^[GC][A-Z2-7]{55}$');
