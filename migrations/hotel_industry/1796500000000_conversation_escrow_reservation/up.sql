-- A conversation's escrow transaction must belong to the conversation's
-- reservation; until now any escrow transaction could be attached. Added NOT
-- VALID: new writes are checked at once, and
-- `1796500000001_validate_conversation_escrow_reservation` checks existing
-- rows in its own transaction. Stops, without changing anything, if existing
-- rows disagree.

-- Block writes (not reads) to both tables before checking them. Every
-- statement below needs this lock or a weaker one, so no lock is upgraded
-- mid-migration.
LOCK TABLE hotel_industry.conversations, hotel_industry.escrow_transactions
    IN SHARE ROW EXCLUSIVE MODE;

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

-- The unique index is the target the two-column foreign key needs; id alone is
-- already unique. A plain index, not a UNIQUE constraint: adding a constraint
-- would block reads too. CREATE INDEX CONCURRENTLY is not possible here,
-- because Hasura runs every migration inside a transaction.
CREATE UNIQUE INDEX escrow_transactions_id_reservation_key
    ON hotel_industry.escrow_transactions (id, reservation_id);

-- Deleting the escrow transaction clears escrow_transaction_id alone, as the
-- existing single-column foreign key does.
ALTER TABLE hotel_industry.conversations
    ADD CONSTRAINT conversations_escrow_reservation_fkey
        FOREIGN KEY (escrow_transaction_id, reservation_id)
        REFERENCES hotel_industry.escrow_transactions (id, reservation_id)
        ON DELETE SET NULL (escrow_transaction_id)
        NOT VALID;
