DROP VIEW IF EXISTS safetrust.chat_participants;

DROP TRIGGER IF EXISTS conversations_prevent_party_change ON safetrust.conversations;
DROP FUNCTION IF EXISTS safetrust.prevent_conversation_party_change();

DROP TRIGGER IF EXISTS conversations_set_host_from_apartment ON safetrust.conversations;
DROP FUNCTION IF EXISTS safetrust.set_conversation_host_from_apartment();
