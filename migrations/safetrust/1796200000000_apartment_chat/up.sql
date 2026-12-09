-- Apartment chat: make safetrust.conversations and safetrust.messages safe to
-- expose through Hasura with participant-only permissions.
--
-- 1. The host of a conversation is always the apartment's owner. Hasura
--    permissions cannot compare a column with another table's column, so the
--    database fills host_id from safetrust.apartments.owner_id on insert. A
--    guest therefore cannot open a conversation with an arbitrary user.
-- 2. A conversation cannot be moved to another apartment, host or guest.
-- 3. chat_participants exposes only the display name (first_name) of each
--    participant, so the chat can show the other person's name without
--    widening safetrust.users (which stays self-only for guest and host).

CREATE OR REPLACE FUNCTION safetrust.set_conversation_host_from_apartment()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = safetrust, pg_temp
AS $$
DECLARE
  v_owner text;
BEGIN
  SELECT owner_id
    INTO v_owner
    FROM safetrust.apartments
   WHERE id = NEW.apartment_id
     AND deleted_at IS NULL;

  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'apartment % has no active owner', NEW.apartment_id
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.host_id := v_owner;
  RETURN NEW;
END;
$$;

REVOKE ALL PRIVILEGES ON FUNCTION safetrust.set_conversation_host_from_apartment() FROM PUBLIC;

DROP TRIGGER IF EXISTS conversations_set_host_from_apartment ON safetrust.conversations;
CREATE TRIGGER conversations_set_host_from_apartment
  BEFORE INSERT ON safetrust.conversations
  FOR EACH ROW
  EXECUTE FUNCTION safetrust.set_conversation_host_from_apartment();

CREATE OR REPLACE FUNCTION safetrust.prevent_conversation_party_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = safetrust, pg_temp
AS $$
BEGIN
  IF NEW.apartment_id IS DISTINCT FROM OLD.apartment_id
     OR NEW.host_id IS DISTINCT FROM OLD.host_id
     OR NEW.guest_id IS DISTINCT FROM OLD.guest_id THEN
    RAISE EXCEPTION 'the apartment, host and guest of a conversation cannot change'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL PRIVILEGES ON FUNCTION safetrust.prevent_conversation_party_change() FROM PUBLIC;

DROP TRIGGER IF EXISTS conversations_prevent_party_change ON safetrust.conversations;
CREATE TRIGGER conversations_prevent_party_change
  BEFORE UPDATE OF apartment_id, host_id, guest_id ON safetrust.conversations
  FOR EACH ROW
  EXECUTE FUNCTION safetrust.prevent_conversation_party_change();

-- One row per participant of each conversation. guest_id and host_id are kept
-- so Hasura can filter on them; only conversation_id, user_id,
-- participant_role and first_name are selectable.
CREATE OR REPLACE VIEW safetrust.chat_participants AS
SELECT
  c.id        AS conversation_id,
  c.guest_id,
  c.host_id,
  u.id        AS user_id,
  CASE WHEN u.id = c.guest_id THEN 'guest' ELSE 'host' END AS participant_role,
  u.first_name
FROM safetrust.conversations c
JOIN safetrust.users u ON u.id IN (c.guest_id, c.host_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hasura') THEN
    EXECUTE 'GRANT SELECT ON safetrust.chat_participants TO hasura'; -- security-reviewed: read-only view of display names, filtered by Hasura permissions
  END IF;
END
$$;
