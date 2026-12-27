-- Link every x402 settlement to the user it was paid for (2/4): backfill.
--
-- Runs in its own transaction, after the columns exist (1797000000000), so it holds only row
-- locks on the settlements it updates and never the table-level lock the
-- schema change needed.
--
-- Rows are filled from the hold each fee bought. Rows without a hold (older
-- booking fees) stay NULL: nothing on them identifies the user.
UPDATE safetrust.x402_settlements AS s
   SET user_id = h.user_id,
       tenant_id = COALESCE(s.tenant_id, h.tenant_id)
  FROM safetrust.booking_holds AS h
 WHERE s.hold_id = h.id
   AND s.user_id IS NULL;
