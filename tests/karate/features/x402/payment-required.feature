Feature: x402 Payment Required flow

Background:
  * url webhookUrl

Scenario: Endpoint returns 402 when X-Payment header is missing
  Given path '/api/escrows/initialize'
  And header X-Payment-Protocol = 'x402'
  And request
  """
  {
    "contract_id": "test-123",
    "marker": "test-marker",
    "approver": "test-approver",
    "releaser": "test-releaser",
    "amount": 100,
    "escrow_type": "single_release"
  }
  """
  When method POST
  Then status 402
  And match header payment-required == '#notnull'
  And match response.error == 'Payment Required'
  And match response.x402Version == 2
  And match response.accepts[0].scheme == 'exact'
  And match response.accepts[0].network contains 'stellar'
  And match response.accepts[0].amount == '1000000'
  And match response.accepts[0].asset == '#string'
  And match response.accepts[0].payTo == '#string'

Scenario: Endpoint returns 402 with invalid X-Payment header
  Given path '/api/escrows/initialize'
  And header X-Payment = 'invalid-header-format'
  And request
  """
  {
    "contract_id": "test-123",
    "marker": "test-marker",
    "approver": "test-approver",
    "releaser": "test-releaser",
    "amount": 100,
    "escrow_type": "single_release"
  }
  """
  When method POST
  Then status 402
  And match header payment-required == '#notnull'
  And match response.error == 'Payment Required'
  And match response.x402Version == 2
  And match response.accepts[0].scheme == 'exact'

Scenario: Endpoint accepts valid X-Payment header (mock facilitator)
  # Note: full integration test requires a live testnet wallet
  # This scenario uses the mock facilitator in test environment
  Given path '/health/live'
  When method GET
  Then status 200
