-- A validated constraint cannot be marked NOT VALID again, so the foreign key
-- is re-created NOT VALID, as `1796500000002_forward_within_conversation`
-- leaves it.
ALTER TABLE hotel_industry.messages
    DROP CONSTRAINT messages_forwarded_same_conversation_fkey,
    ADD CONSTRAINT messages_forwarded_same_conversation_fkey
        FOREIGN KEY (forwarded_from_id, conversation_id)
        REFERENCES hotel_industry.messages (id, conversation_id)
        ON DELETE SET NULL (forwarded_from_id)
        NOT VALID;
