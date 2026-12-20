-- A validated constraint cannot be marked NOT VALID again, so the foreign key
-- is re-created NOT VALID, as `1796500000000_conversation_escrow_reservation`
-- leaves it.
ALTER TABLE hotel_industry.conversations
    DROP CONSTRAINT conversations_escrow_reservation_fkey,
    ADD CONSTRAINT conversations_escrow_reservation_fkey
        FOREIGN KEY (escrow_transaction_id, reservation_id)
        REFERENCES hotel_industry.escrow_transactions (id, reservation_id)
        ON DELETE SET NULL (escrow_transaction_id)
        NOT VALID;
