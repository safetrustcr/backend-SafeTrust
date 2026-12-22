Feature: POST /reconciliation/sync-escrows — Big O linear scaling verification

  # Validates that sync duration grows linearly with n (number of escrows).
  #
  # Theory:
  #   chunkArray(n, 50)            → O(n) time
  #   fetchEscrowsByContractIds    → O(⌈n/50⌉) network calls
  #   syncChunk per chunk          → O(k) DB writes, k <= 50
  #   Total sync                   → O(n) dominated by DB writes
  #
  # Test strategy:
  #   Run sync at n=1, 50, 100, 200.
  #   Assert absolute ceiling per n (generous, network-tolerant).
  #   Assert that durationMs(n=200) / durationMs(n=1) < 400
  #   (allows for constant factors but rejects O(n²) which would give ratio ~40000)
  #
  # These tests use USE_MOCK_DATA=true so TW network calls are simulated.
  # The DB write path (syncChunk → UPSERT) is real.
  #
  # Isolation: the sync handler reconciles every tenant that owns escrow rows,
  # so parking rows under another tenant id would still be counted. Each
  # scenario instead clears the safetrust tenant's rows (as
  # sync-escrows-chunk-behavior.feature does) and seeds only its own fixtures;
  # the shared fixture escrows are reseeded once the feature finishes.

  Background:
    * url webhookUrl
    * configure headers = { 'Content-Type': 'application/json', 'x-hasura-event-secret': '#(eventSecret)' }
    * db.execute(karate.read('file:tests/karate/fixtures/seed-test-users.sql'))
    * def clearPerfFixtures =
    """
    function() {
      db.execute("DELETE FROM safetrust.trustless_work_escrows WHERE contract_id LIKE 'PERF_TEST_%' OR contract_id LIKE 'SCALE_TEST_%' OR contract_id LIKE 'CTEST_CHUNK_%'");
    }
    """
    * def prepareBenchmark =
    """
    function() {
      // Only this scenario's rows may be synced, so chunk counts equal ⌈n/50⌉.
      db.execute("DELETE FROM safetrust.trustless_work_escrows WHERE tenant_id = 'safetrust'");
    }
    """
    # Failure-safe: always drop benchmark fixtures, then restore the shared
    # fixture escrows for any feature that runs after this one.
    * configure afterScenario = function(){ clearPerfFixtures(); }
    * configure afterFeature = function(){ db.execute(karate.read('file:tests/karate/fixtures/seed-test-escrows.sql')) }

  Scenario: n=1 escrow — baseline O(1) sync duration < 5s
    * prepareBenchmark()
    * db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, tenant_id) VALUES ('PERF_TEST_001', 'GMARKER', 'GAPPROVER', 'GRELEASER', 'single_release', 'created', 'USDC', 100, 'safetrust') ON CONFLICT (contract_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id")
    Given path '/reconciliation/sync-escrows'
    When method POST
    Then status 200
    And match response.success == true
    And match response.data.totalEscrows == 1
    And match response.data.chunks == 1
    And match response.data.errors == '#number'
    And assert response.data.durationMs < 5000
    # Persist baseline for the n=200 O(n) ratio check (scenarios do not share karate.set)
    * eval java.lang.System.setProperty('syncPerfBaselineMs', '' + response.data.durationMs)
    * karate.set('baseline', response.data.durationMs)

  Scenario: n=50 escrow — O(n) sync duration < 15s and chunks == 1
    * prepareBenchmark()
    * db.execute(karate.read('file:tests/karate/fixtures/seed-50-escrows.sql'))
    Given path '/reconciliation/sync-escrows'
    When method POST
    Then status 200
    And match response.success == true
    And match response.data.totalEscrows == 50
    And match response.data.chunks == 1
    And match response.data.errors == '#number'
    And assert response.data.durationMs < 15000

  Scenario: n=100 escrow — O(n) sync duration < 25s and chunks == 2
    * prepareBenchmark()
    * db.execute(karate.read('file:tests/karate/fixtures/seed-50-escrows.sql'))
    * db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, tenant_id) SELECT 'PERF_TEST_EXTRA_' || LPAD(i::text, 3, '0'), 'GMARKER', 'GAPPROVER', 'GRELEASER', 'single_release', 'created', 'USDC', 100, 'safetrust' FROM generate_series(1, 50) AS s(i) ON CONFLICT (contract_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id")
    Given path '/reconciliation/sync-escrows'
    When method POST
    Then status 200
    And match response.success == true
    And match response.data.totalEscrows == 100
    And match response.data.chunks == 2
    And match response.data.errors == '#number'
    And assert response.data.durationMs < 25000

  Scenario: n=200 escrow — O(n) scaling ratio vs n=1 must be < 400 (rejects O(n²))
    * prepareBenchmark()
    * db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, tenant_id) SELECT 'SCALE_TEST_' || LPAD(i::text, 3, '0'), 'GMARKER', 'GAPPROVER', 'GRELEASER', 'single_release', 'created', 'USDC', 100, 'safetrust' FROM generate_series(1, 200) AS s(i) ON CONFLICT (contract_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id")
    Given path '/reconciliation/sync-escrows'
    When method POST
    Then status 200
    And match response.success == true
    And match response.data.totalEscrows == 200
    And match response.data.chunks == 4
    And match response.data.errors == '#number'
    And assert response.data.durationMs < 50000
    # O(n) check: duration for 200 escrows should be < 400x duration for 1 escrow
    # O(n²) would give ~40000x ratio — far exceeds this bound
    # This assertion catches quadratic regressions without requiring exact timing
    # Baseline is set by the n=1 scenario via System property (karate.set does not span scenarios)
    * def baselineStr = java.lang.System.getProperty('syncPerfBaselineMs')
    * if (baselineStr == null) karate.fail('syncPerfBaselineMs missing — n=1 scenario must run first in this feature')
    * def baseline = java.lang.Double.parseDouble(baselineStr)
    * def ratio = response.data.durationMs / baseline
    * print 'sync O(n) ratio n=200/n=1 =', ratio, 'baselineMs=', baseline, 'durationMs=', response.data.durationMs
    And assert ratio < 400
