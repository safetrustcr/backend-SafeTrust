-- A forwarded message must come from the same conversation, so a forward can
-- never copy a message into a conversation whose participants could not see
-- the original. Expressed as a two-column foreign key on the table itself:
-- messages (forwarded_from_id, conversation_id) → messages (id, conversation_id).
-- Added NOT VALID: new writes are checked at once, and
-- `1796500000003_validate_forward_within_conversation` checks existing rows in
-- its own transaction. Stops, without changing anything, if existing rows
-- disagree.

-- Block writes (not reads) before checking. Every statement below needs this
-- lock or a weaker one, so no lock is upgraded mid-migration.
LOCK TABLE hotel_industry.messages IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM hotel_industry.messages m
        JOIN hotel_industry.messages original ON original.id = m.forwarded_from_id
        WHERE original.conversation_id <> m.conversation_id
    ) THEN
        RAISE EXCEPTION 'Fix these hotel_industry rows before migrating: messages forwarded from another conversation';
    END IF;
END
$$;

-- The unique index is the target the two-column foreign key needs; id alone is
-- already unique. A plain index, not a UNIQUE constraint: adding a constraint
-- would block reads too. CREATE INDEX CONCURRENTLY is not possible here,
-- because Hasura runs every migration inside a transaction.
CREATE UNIQUE INDEX messages_id_conversation_key
    ON hotel_industry.messages (id, conversation_id);

-- Deleting the original clears forwarded_from_id alone, as the existing
-- single-column foreign key does.
ALTER TABLE hotel_industry.messages
    ADD CONSTRAINT messages_forwarded_same_conversation_fkey
        FOREIGN KEY (forwarded_from_id, conversation_id)
        REFERENCES hotel_industry.messages (id, conversation_id)
        ON DELETE SET NULL (forwarded_from_id)
        NOT VALID;
