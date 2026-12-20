-- Second, separate transaction: validate the NOT VALID foreign key added by
-- `1796500000000_conversation_escrow_reservation`. VALIDATE CONSTRAINT takes
-- SHARE UPDATE EXCLUSIVE on conversations and ROW SHARE on
-- escrow_transactions, so writes keep running while it scans.
ALTER TABLE hotel_industry.conversations
    VALIDATE CONSTRAINT conversations_escrow_reservation_fkey;
