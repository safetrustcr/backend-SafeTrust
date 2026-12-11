Feature: Hotel permissions: public listings, private bookings and chat

  Anyone can browse hotels and bookable rooms. Who owns a hotel, who booked a
  room and what they wrote stay visible only to the people involved. Callers are
  matched by the x-hasura-firebase-uid claim. Their x-hasura-user-id is set to a
  different value, as for a reconciled legacy account, to prove it is not used.

  Background:
    * url baseUrl
    * def UUID = Java.type('java.util.UUID')
    * def uuid = function() { return UUID.randomUUID().toString() }
    * def ownerId = uuid()
    * def guestId = uuid()
    * def strangerId = uuid()
    * def hotelId = uuid()
    * def roomTypeId = uuid()
    * def roomId = uuid()
    * def closedRoomId = uuid()
    * def bookingId = uuid()
    * def addUser = function(id) { hotelDb.execute("INSERT INTO hotel_industry.users (id, firebase_uid, email) VALUES ('" + id + "', 'fb-" + id + "', '" + id + "@example.test')") }
    * addUser(ownerId)
    * addUser(guestId)
    * addUser(strangerId)
    * hotelDb.execute("INSERT INTO hotel_industry.hotels (id, name, address_line, created_by_user_id) VALUES ('" + hotelId + "', 'Listing test hotel', 'Test address', '" + ownerId + "')")
    * hotelDb.execute("INSERT INTO hotel_industry.room_types (id, name) VALUES ('" + roomTypeId + "', '" + roomTypeId.substring(0, 8) + "')")
    * hotelDb.execute("INSERT INTO hotel_industry.rooms (id, hotel_id, room_type_id, room_number, price_night, capacity, is_active) VALUES ('" + roomId + "', '" + hotelId + "', '" + roomTypeId + "', '101', 100, 2, true), ('" + closedRoomId + "', '" + hotelId + "', '" + roomTypeId + "', '102', 100, 2, false)")
    * hotelDb.execute("INSERT INTO hotel_industry.reservations (id, room_id, guest_user_id, wallet_address, check_in, check_out, capacity, total_amount, reservation_status) VALUES ('" + bookingId + "', '" + roomId + "', '" + guestId + "', 'GTEST', '2040-01-01', '2040-01-05', 2, 400, 'CONFIRMED')")
    * configure afterScenario =
      """
      function() {
        hotelDb.execute("DELETE FROM hotel_industry.conversations WHERE reservation_id = '" + bookingId + "'");
        hotelDb.execute("DELETE FROM hotel_industry.reservations WHERE id = '" + bookingId + "'");
        hotelDb.execute("DELETE FROM hotel_industry.hotels WHERE id = '" + hotelId + "'");
        hotelDb.execute("DELETE FROM hotel_industry.room_types WHERE id = '" + roomTypeId + "'");
        hotelDb.execute("DELETE FROM hotel_industry.users WHERE id IN ('" + ownerId + "', '" + guestId + "', '" + strangerId + "')");
      }
      """
    * def gql =
      """
      function(role, userId, query, variables) {
        return karate.call('file:tests/karate/features/chat/graphql.feature', {
          role: role, userId: 'st-' + userId, firebaseUid: 'fb-' + userId, query: query, variables: variables || {}
        }).response;
      }
      """
    * def startChat =
      """
      function(role, caller, host, guest) {
        return gql(role, caller,
          'mutation ($o: hotel_industry_conversations_insert_input!) { insert_hotel_industry_conversations_one(object: $o) { id } }',
          { o: { reservation_id: bookingId, host_id: host, guest_id: guest } });
      }
      """

  Scenario Outline: <role> browses the listing but not its private fields
    * def listing = gql('<role>', strangerId, 'query ($id: uuid!) { hotel_industry_hotels_by_pk(id: $id) { name rooms { room_number } } }', { id: hotelId })
    * match listing.errors == '#notpresent'
    * match listing.data.hotel_industry_hotels_by_pk == { name: 'Listing test hotel', rooms: [{ room_number: '101' }] }
    * match gql('<role>', strangerId, '{ hotel_industry_hotels { created_by_user_id } }').errors == '#notnull'

    Examples:
      | role      |
      | anonymous |
      | guest     |
      | host      |

  Scenario: Signed-out visitors cannot read people or bookings
    * match gql('anonymous', '', '{ hotel_industry_users { id } }').errors == '#notnull'
    * match gql('anonymous', '', '{ hotel_reservations { id } }').errors == '#notnull'
    * match gql('anonymous', '', '{ hotel_industry_hotel_members { user_id } }').errors == '#notnull'

  Scenario: A host sees the inactive rooms of their own hotel
    * def own = gql('host', ownerId, 'query ($id: uuid!) { hotel_industry_rooms(where: {hotel_id: {_eq: $id}}) { id } }', { id: hotelId })
    * match own.data.hotel_industry_rooms == '#[2]'

  Scenario: A booking is visible only to its guest and its hotel
    * def query = '{ hotel_reservations { id } }'
    * match gql('guest', guestId, query).data.hotel_reservations == [{ id: '#(bookingId)' }]
    * match gql('host', ownerId, query).data.hotel_reservations == [{ id: '#(bookingId)' }]
    * match gql('guest', strangerId, query).data.hotel_reservations == []
    * match gql('host', strangerId, query).data.hotel_reservations == []

  Scenario: Only the guest and the hotel of a booking can chat about it
    * match startChat('guest', strangerId, ownerId, strangerId).errors == '#notnull'
    * match startChat('guest', guestId, strangerId, guestId).errors == '#notnull'
    * match startChat('host', strangerId, strangerId, guestId).errors == '#notnull'
    * match startChat('host', ownerId, ownerId, strangerId).errors == '#notnull'
    # The database refuses it too, whoever writes it.
    * def wrongGuest =
      """
      (function() {
        try {
          hotelDb.execute("INSERT INTO hotel_industry.conversations (reservation_id, host_id, guest_id) VALUES ('" + bookingId + "', '" + ownerId + "', '" + strangerId + "')");
          return 'saved';
        } catch (e) { return 'rejected'; }
      })()
      """
    * match wrongGuest == 'rejected'

    * def chat = startChat('guest', guestId, ownerId, guestId)
    * match chat.errors == '#notpresent'
    * def chatId = chat.data.insert_hotel_industry_conversations_one.id
    * def send = 'mutation ($o: hotel_industry_messages_insert_input!) { insert_hotel_industry_messages_one(object: $o) { id } }'
    * match gql('host', ownerId, send, { o: { conversation_id: chatId, sender_id: ownerId, body: 'Welcome' } }).errors == '#null'
    # Nobody can write as someone else, or into a conversation they are not part of.
    * match gql('host', ownerId, send, { o: { conversation_id: chatId, sender_id: guestId, body: 'Forged' } }).errors == '#notnull'
    * match gql('guest', strangerId, send, { o: { conversation_id: chatId, sender_id: strangerId, body: 'Hello' } }).errors == '#notnull'
    * match gql('guest', guestId, '{ hotel_industry_messages { body } }').data.hotel_industry_messages == [{ body: 'Welcome' }]
    * match gql('guest', strangerId, '{ hotel_industry_messages { body } }').data.hotel_industry_messages == []

  Scenario: A room cannot be booked twice for the same night
    * def overlap = "SELECT 1 FROM hotel_industry.reservations WHERE room_id = '" + roomId + "'"
    * def result =
      """
      (function() {
        try {
          hotelDb.execute("INSERT INTO hotel_industry.reservations (room_id, guest_user_id, wallet_address, check_in, check_out, capacity, total_amount) VALUES ('" + roomId + "', '" + guestId + "', 'GTEST', '2040-01-04', '2040-01-06', 2, 200)");
          return 'booked';
        } catch (e) {
          // Only the overlap constraint counts; any other error fails the test with its cause.
          var message = String(e);
          return message.indexOf('reservations_room_date_overlap') >= 0 ? 'rejected' : message;
        }
      })()
      """
    * match result == 'rejected'
    * match hotelDb.query(overlap) == '#[1]'
