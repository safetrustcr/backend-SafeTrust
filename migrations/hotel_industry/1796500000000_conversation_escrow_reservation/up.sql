-- A conversation's escrow transaction must belong to the conversation's
-- reservation; until now any escrow transaction could be attached. Added NOT
-- VALID: new writes are checked at once, and
-- `1796500000001_validate_conversation_escrow_reservation` checks existing
-- rows in its own transaction. Stops, without changing anything, if existing
-- rows disagree.

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM hotel_industry.conversations c
        JOIN hotel_industry.escrow_transactions t ON t.id = c.escrow_transaction_id
        WHERE t.reservation_id <> c.reservation_id
    ) THEN
        RAISE EXCEPTION 'Fix these hotel_industry rows before migrating: conversations whose escrow transaction belongs to another reservation';
    END IF;
END
$$;

-- The unique constraint is the target the two-column foreign key needs; id
-- alone is already unique.
ALTER TABLE hotel_industry.escrow_transactions
    ADD CONSTRAINT escrow_transactions_id_reservation_key UNIQUE (id, reservation_id);

-- Deleting the escrow transaction clears escrow_transaction_id alone, as the
-- existing single-column foreign key does.
ALTER TABLE hotel_industry.conversations
    ADD CONSTRAINT conversations_escrow_reservation_fkey
        FOREIGN KEY (escrow_transaction_id, reservation_id)
        REFERENCES hotel_industry.escrow_transactions (id, reservation_id)
        ON DELETE SET NULL (escrow_transaction_id)
        NOT VALID;
