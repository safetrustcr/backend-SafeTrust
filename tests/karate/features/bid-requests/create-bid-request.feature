Feature: POST /api/bid-requests

  Background:
    * url webhookUrl
    * def validToken = karate.call('classpath:helpers/get-firebase-token.js')
    * db.execute(karate.read('file:tests/karate/fixtures/seed-test-users.sql'))
    * db.execute(karate.read('file:tests/karate/fixtures/seed-test-apartments.sql'))
    * db.execute("DELETE FROM safetrust.bid_requests")

  Scenario: Valid body → 201, bid in DB
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request
    """
    {
      "apartment_id": "00000000-0000-0000-0000-000000000001",
      "proposed_price": 4500.00,
      "desired_move_in": "2026-06-01T00:00:00Z"
    }
    """
    When method POST
    Then status 201
    And match response.bid.current_status == 'PENDING'
    And match response.bid.bidder_id == 'tenant-456'
    
    * def count = db.query("SELECT COUNT(*) FROM safetrust.bid_requests WHERE apartment_id = '00000000-0000-0000-0000-000000000001' AND bidder_id = 'tenant-456'")
    And match count[0].count == '1'

  Scenario: Duplicate pending bid → 409
    # First bid
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request
    """
    {
      "apartment_id": "00000000-0000-0000-0000-000000000002",
      "proposed_price": 1400.00,
      "desired_move_in": "2026-06-01T00:00:00Z"
    }
    """
    When method POST
    Then status 201

    # Second bid for same apartment
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request
    """
    {
      "apartment_id": "00000000-0000-0000-0000-000000000002",
      "proposed_price": 1450.00,
      "desired_move_in": "2026-06-01T00:00:00Z"
    }
    """
    When method POST
    Then status 409
    And match response.error == 'Duplicate pending bid'

  Scenario: Missing fields → 400
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And request { "proposed_price": 1000 }
    When method POST
    Then status 400
    And match response.error == 'Missing required fields'
    And match response.code == 'validation_error'

  Scenario: Non-UUID apartmentId → 400
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request
    """
    {
      "apartmentId": "not-a-uuid",
      "proposedPrice": 1000,
      "desiredMoveIn": "2026-06-01T00:00:00Z"
    }
    """
    When method POST
    Then status 400
    And match response.error == 'apartmentId must be a valid UUID'
    And match response.code == 'validation_error'

  Scenario: Boolean proposedPrice → 400
    Given path '/api/bid-requests'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request
    """
    {
      "apartmentId": "00000000-0000-0000-0000-000000000001",
      "proposedPrice": true,
      "desiredMoveIn": "2026-06-01T00:00:00Z"
    }
    """
    When method POST
    Then status 400
    And match response.error == 'proposedPrice must be a positive number'
    And match response.code == 'validation_error'

  Scenario: No token → 401
    Given path '/api/bid-requests'
    And request { "apartment_id": "..." }
    When method POST
    Then status 401
