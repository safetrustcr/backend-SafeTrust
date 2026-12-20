Feature: POST /api/auth/sync-wallet

  Background:
    * url webhookUrl
    * def validToken = karate.call('classpath:helpers/get-firebase-token.js')
    # owner-123 is seeded by seed-test-users.sql
    * def testUid = 'owner-123'
    # Real, checksum-valid Stellar address (generated). The previous fixture
    # 'GDQEREN...J7Z' was fabricated and now fails the strkey checksum
    # validation performed with @stellar/stellar-sdk (lib/stellar-wallet.ts).
    * def stellarAddress = 'GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57'
    # ETH address for testing non-STELLAR chain (STELLAR now requires challenge-verify flow)
    * def ethAddress = '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B'
    * db.execute(karate.read('file:tests/karate/fixtures/seed-test-users.sql'))
    * db.execute("DELETE FROM safetrust.user_wallets WHERE wallet_address = '" + ethAddress + "'")

  Scenario: Insert new ETH wallet → 200 with success and wallet_address
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: '#(ethAddress)', chain_type: 'ETH', is_primary: true }
    When method POST
    Then status 200
    And match response.success == true
    And match response.wallet_address == ethAddress
    * def rows = db.query("SELECT * FROM safetrust.user_wallets WHERE wallet_address = '" + ethAddress + "'")
    And match rows[0].user_id == testUid
    And match rows[0].chain_type == 'ETH'
    And match rows[0].is_primary == '#? _ == "true" || _ == "t" || _ == true'

  Scenario: Upsert same address for same user updates is_primary
    * db.execute("INSERT INTO safetrust.user_wallets (user_id, wallet_address, chain_type, is_primary) VALUES ('" + testUid + "', '" + ethAddress + "', 'ETH', false)")
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: '#(ethAddress)', chain_type: 'ETH', is_primary: true }
    When method POST
    Then status 200
    And match response.success == true
    * def rows = db.query("SELECT * FROM safetrust.user_wallets WHERE wallet_address = '" + ethAddress + "'")
    And match rows[0].user_id == testUid
    And match rows[0].is_primary == '#? _ == "true" || _ == "t" || _ == true'

  Scenario: Registering wallet owned by another user returns 409
    * db.execute("INSERT INTO safetrust.user_wallets (user_id, wallet_address, chain_type, is_primary) VALUES ('tenant-456', '" + ethAddress + "', 'ETH', false)")
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: '#(ethAddress)', chain_type: 'ETH', is_primary: false }
    When method POST
    Then status 409
    And match response.error == 'WALLET_ALREADY_REGISTERED'

  Scenario: Missing wallet_address → 400
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { chain_type: 'ETH', is_primary: false }
    When method POST
    Then status 400
    And match response.error == 'validation_failed'
    And match response.fields.wallet_address == '#string'

  Scenario: Invalid chain_type → 400
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: '#(ethAddress)', chain_type: 'INVALID', is_primary: false }
    When method POST
    Then status 400
    And match response.error == 'validation_failed'
    And match response.fields.chain_type == '#string'

  Scenario: STELLAR wallet requires challenge-verify flow → 400
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: '#(stellarAddress)', chain_type: 'STELLAR', is_primary: false }
    When method POST
    Then status 400
    And match response.error == 'WALLET_CHALLENGE_REQUIRED'

  Scenario: Invalid Stellar address format → 400
    Given path '/api/auth/sync-wallet'
    And header Authorization = 'Bearer ' + validToken
    And header x-test-uid = testUid
    And request { wallet_address: 'not-a-stellar-address', chain_type: 'STELLAR', is_primary: false }
    When method POST
    Then status 400
    And match response.error == 'Invalid Stellar wallet address'

  Scenario: No token → 401
    Given path '/api/auth/sync-wallet'
    And request { wallet_address: '#(ethAddress)', chain_type: 'ETH', is_primary: false }
    When method POST
    Then status 401
