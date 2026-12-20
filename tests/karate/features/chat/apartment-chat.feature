Feature: Apartment chat permissions (safetrust conversations and messages)

  Only the guest and the host of a conversation can read it or write to it.
  The host is always the apartment owner, a message is always sent as the
  caller, and only the recipient marks a message read.

  Background:
    * url baseUrl
    * def UUID = Java.type('java.util.UUID')
    * def run = UUID.randomUUID().toString().substring(0, 8)
    * def hostId = 'chat-host-' + run
    * def guestA = 'chat-guest-a-' + run
    * def guestB = 'chat-guest-b-' + run
    * def apartmentId = UUID.randomUUID().toString()
    * db.execute("INSERT INTO safetrust.users (id, firebase_uid, email, first_name) VALUES ('" + hostId + "', '" + hostId + "', '" + hostId + "@example.test', 'Hana')")
    * db.execute("INSERT INTO safetrust.users (id, firebase_uid, email, first_name) VALUES ('" + guestA + "', '" + guestA + "', '" + guestA + "@example.test', 'Ana')")
    * db.execute("INSERT INTO safetrust.users (id, firebase_uid, email, first_name) VALUES ('" + guestB + "', '" + guestB + "', '" + guestB + "@example.test', 'Beto')")
    * db.execute("INSERT INTO safetrust.apartments (id, owner_id, name, price, warranty_deposit, coordinates, address, available_from) VALUES ('" + apartmentId + "', '" + hostId + "', 'Chat test apartment', 100, 200, point(-84.08, 9.93), '{\"city\": \"San José\"}', NOW())")
    # Remove this scenario's rows: messages go with their conversation.
    * configure afterScenario =
      """
      function() {
        db.execute("DELETE FROM safetrust.conversations WHERE apartment_id = '" + apartmentId + "'");
        db.execute("DELETE FROM safetrust.apartments WHERE id = '" + apartmentId + "'");
        db.execute("DELETE FROM safetrust.users WHERE id IN ('" + hostId + "', '" + guestA + "', '" + guestB + "')");
      }
      """

    * def startConversation =
      """
      function(userId, object) {
        var result = karate.call('this:graphql.feature', {
          role: 'guest',
          userId: userId,
          query: 'mutation ($object: safetrust_conversations_insert_input!) { insert_safetrust_conversations_one(object: $object) { id hostId guestId } }',
          variables: { object: object }
        });
        return result.response;
      }
      """
    * def gql =
      """
      function(role, userId, query, variables) {
        return karate.call('this:graphql.feature', {
          role: role, userId: userId, query: query, variables: variables || {}
        }).response;
      }
      """

  Scenario: A guest starts a conversation and the host is always the apartment owner
    * def created = startConversation(guestA, { apartmentId: apartmentId })
    * match created.errors == '#notpresent'
    * match created.data.insert_safetrust_conversations_one.hostId == hostId
    * match created.data.insert_safetrust_conversations_one.guestId == guestA

    # host_id is not an insertable column, so a guest cannot pick another host.
    * def forged = startConversation(guestB, { apartmentId: apartmentId, hostId: guestA })
    * match forged.errors == '#present'
    * def rows = db.query("SELECT count(*) AS n FROM safetrust.conversations WHERE apartment_id = '" + apartmentId + "' AND guest_id = '" + guestB + "'")
    * match rows[0].n == '0'

  Scenario: Another guest cannot read, message or update someone else's conversation
    * def created = startConversation(guestA, { apartmentId: apartmentId })
    * def conversationId = created.data.insert_safetrust_conversations_one.id

    * def read = gql('guest', guestB, 'query ($id: uuid!) { safetrust_conversations(where: {id: {_eq: $id}}) { id } safetrust_messages(where: {conversationId: {_eq: $id}}) { id } }', { id: conversationId })
    * match read.data.safetrust_conversations == []
    * match read.data.safetrust_messages == []

    * def send = gql('guest', guestB, 'mutation ($object: safetrust_messages_insert_input!) { insert_safetrust_messages_one(object: $object) { id } }', { object: { conversationId: conversationId, body: 'not my conversation' } })
    * match send.errors == '#present'

    * def update = gql('guest', guestB, 'mutation ($id: uuid!) { update_safetrust_conversations_by_pk(pk_columns: {id: $id}, _set: {status: "blocked"}) { id } }', { id: conversationId })
    * match update.data.update_safetrust_conversations_by_pk == null
    * def status = db.query("SELECT status FROM safetrust.conversations WHERE id = '" + conversationId + "'")
    * match status[0].status == 'active'

  Scenario: Messages are sent as the caller and only the recipient marks them read
    * def created = startConversation(guestA, { apartmentId: apartmentId })
    * def conversationId = created.data.insert_safetrust_conversations_one.id

    # sender_id is not an insertable column, so nobody can send as someone else.
    * def spoof = gql('guest', guestA, 'mutation ($object: safetrust_messages_insert_input!) { insert_safetrust_messages_one(object: $object) { id } }', { object: { conversationId: conversationId, body: 'hi', senderId: hostId } })
    * match spoof.errors == '#present'

    * def sent = gql('guest', guestA, 'mutation ($object: safetrust_messages_insert_input!) { insert_safetrust_messages_one(object: $object) { id senderId } }', { object: { conversationId: conversationId, body: 'Is the apartment free in May?' } })
    * match sent.errors == '#notpresent'
    * match sent.data.insert_safetrust_messages_one.senderId == guestA
    * def messageId = sent.data.insert_safetrust_messages_one.id

    * def lastMessage = db.query("SELECT last_message_at IS NOT NULL AS set FROM safetrust.conversations WHERE id = '" + conversationId + "'")
    * match lastMessage[0].set == 't'

    # The sender cannot mark their own message read.
    * def ownRead = gql('guest', guestA, 'mutation ($id: uuid!) { update_safetrust_messages_by_pk(pk_columns: {id: $id}, _set: {readAt: "now()"}) { id } }', { id: messageId })
    * match ownRead.data.update_safetrust_messages_by_pk == null

    # The host sees the message and marks it read.
    * def hostView = gql('host', hostId, 'query ($id: uuid!) { safetrust_messages(where: {conversationId: {_eq: $id}}) { id body } }', { id: conversationId })
    * match hostView.data.safetrust_messages == [{ id: '#(messageId)', body: 'Is the apartment free in May?' }]
    * def hostRead = gql('host', hostId, 'mutation ($id: uuid!) { update_safetrust_messages_by_pk(pk_columns: {id: $id}, _set: {readAt: "now()"}) { id readAt } }', { id: messageId })
    * match hostRead.data.update_safetrust_messages_by_pk.readAt == '#string'

  Scenario: Users cannot send automated messages or write to a blocked conversation
    * def created = startConversation(guestA, { apartmentId: apartmentId })
    * def conversationId = created.data.insert_safetrust_conversations_one.id

    * def automated = gql('guest', guestA, 'mutation ($object: safetrust_messages_insert_input!) { insert_safetrust_messages_one(object: $object) { id } }', { object: { conversationId: conversationId, body: 'fake', isAutomated: true, eventType: 'funds_released' } })
    * match automated.errors == '#present'

    * def blocked = gql('host', hostId, 'mutation ($id: uuid!) { update_safetrust_conversations_by_pk(pk_columns: {id: $id}, _set: {status: "blocked"}) { status } }', { id: conversationId })
    * match blocked.data.update_safetrust_conversations_by_pk.status == 'blocked'

    * def afterBlock = gql('guest', guestA, 'mutation ($object: safetrust_messages_insert_input!) { insert_safetrust_messages_one(object: $object) { id } }', { object: { conversationId: conversationId, body: 'still there?' } })
    * match afterBlock.errors == '#present'

  Scenario: Participants see each other's first name, never contact details
    * def created = startConversation(guestA, { apartmentId: apartmentId })
    * def conversationId = created.data.insert_safetrust_conversations_one.id

    * def names = gql('guest', guestA, 'query ($id: uuid!) { safetrust_chat_participants(where: {conversationId: {_eq: $id}}, order_by: {participantRole: asc}) { userId participantRole firstName } }', { id: conversationId })
    * match names.data.safetrust_chat_participants == [{ userId: '#(guestA)', participantRole: 'guest', firstName: 'Ana' }, { userId: '#(hostId)', participantRole: 'host', firstName: 'Hana' }]

    * def outsider = gql('guest', guestB, 'query ($id: uuid!) { safetrust_chat_participants(where: {conversationId: {_eq: $id}}) { userId } }', { id: conversationId })
    * match outsider.data.safetrust_chat_participants == []

    # The host relationship points at safetrust.users, which stays self-only.
    * def contact = gql('guest', guestA, 'query ($id: uuid!) { safetrust_conversations(where: {id: {_eq: $id}}) { host { email phone_number } } }', { id: conversationId })
    * match contact.data.safetrust_conversations[0].host == null
