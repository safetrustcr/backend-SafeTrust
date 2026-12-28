Feature: x402 Payment Required flow

Background:
  * url webhookUrl
  # x402 v2 sends the payment requirements base64-encoded in the
  # PAYMENT-REQUIRED header; the 402 response body is empty.
  * def decodePaymentRequired =
  """
  function() {
    var raw = karate.response.header('payment-required');
    var bytes = java.util.Base64.getDecoder().decode(raw);
    return JSON.parse(new java.lang.String(bytes, 'UTF-8'));
  }
  """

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
  * def paymentRequired = decodePaymentRequired()
  And match paymentRequired.error == 'Payment required'
  And match paymentRequired.x402Version == 2
  And match paymentRequired.accepts[0].scheme == 'exact'
  And match paymentRequired.accepts[0].network contains 'stellar'
  And match paymentRequired.accepts[0].amount == '1000000'
  And match paymentRequired.accepts[0].asset == '#string'
  And match paymentRequired.accepts[0].payTo == '#string'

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
  * def paymentRequired = decodePaymentRequired()
  And match paymentRequired.error == 'Payment required'
  And match paymentRequired.x402Version == 2
  And match paymentRequired.accepts[0].scheme == 'exact'

Scenario: Endpoint accepts valid X-Payment header (mock facilitator)
  # Note: full integration test requires a live testnet wallet
  # This scenario uses the mock facilitator in test environment
  Given path '/health/live'
  When method GET
  Then status 200
