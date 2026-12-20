-- Second, separate transaction: validate the NOT VALID foreign key added by
-- `1796500000002_forward_within_conversation`. VALIDATE CONSTRAINT takes SHARE
-- UPDATE EXCLUSIVE and ROW SHARE on messages, so writes keep running while it
-- scans.
ALTER TABLE hotel_industry.messages
    VALIDATE CONSTRAINT messages_forwarded_same_conversation_fkey;
