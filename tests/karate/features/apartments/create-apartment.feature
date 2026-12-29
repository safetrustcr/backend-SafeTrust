Feature: POST /api/apartments

  Background:
    * url webhookUrl
    * def validToken = karate.call('classpath:helpers/get-firebase-token.js')
    * db.execute(karate.read('file:tests/karate/fixtures/seed-test-users.sql'))
    * db.execute("INSERT INTO safetrust.user_roles (user_id, role_id) SELECT 'owner-123', id FROM safetrust.roles WHERE name = 'host' ON CONFLICT DO NOTHING")

  Scenario: Valid body → 201, apartment in DB
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'owner-123'
    And request
    """
    {
      "name": "New Modern Flat",
      "location": "San José",
      "pricePerNight": 85.00,
      "rooms": 2,
      "bathrooms": 1,
      "petFriendly": true,
      "description": "City center"
    }
    """
    When method POST
    Then status 201
    And match response.apartment.name == 'New Modern Flat'
    And match response.apartment.owner_id == 'owner-123'
    And match response.apartment.warranty_deposit == 170
    
    * def count = db.query("SELECT COUNT(*) FROM safetrust.apartments WHERE name = 'New Modern Flat'")
    And match count[0].count == '1'

  Scenario: Host sets the deposit → 201
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'owner-123'
    And request { "name": "Furnished Studio", "location": "San José", "pricePerNight": 35, "securityDeposit": 400 }
    When method POST
    Then status 201
    And match response.apartment.warranty_deposit == 400

  Scenario: Deposit above the maximum → 400
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'owner-123'
    And request { "name": "Furnished Studio", "location": "San José", "pricePerNight": 35, "securityDeposit": 5000.01 }
    When method POST
    Then status 400
    And match response.fields.securityDeposit == '#present'

  Scenario: Missing name → 400
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'owner-123'
    And request { "price": 1000 }
    When method POST
    Then status 400
    And match response.error == 'validation_failed'
    And match response.fields == '#object'

  Scenario: Missing pricePerNight → 400
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'owner-123'
    And request { "name": "No Price" }
    When method POST
    Then status 400
    And match response.error == 'validation_failed'
    And match response.fields == '#object'

  Scenario: Guest cannot create an apartment
    Given path '/api/apartments'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = 'tenant-456'
    And request { "name": "Guest Listing", "location": "San José", "pricePerNight": 40 }
    When method POST
    Then status 403

  Scenario: No token → 401
    Given path '/api/apartments'
    And request { "name": "Anon" }
    When method POST
    Then status 401
