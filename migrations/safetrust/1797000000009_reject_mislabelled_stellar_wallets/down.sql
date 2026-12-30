-- Released rows are not restored: they were unproven claims on Stellar addresses.
ALTER TABLE safetrust.user_wallets
  DROP CONSTRAINT IF EXISTS user_wallets_stellar_address_chain;
