Feature: Restricted reconciliation and confirmation-retry health summary

  # get_sync_health_summary replaces get_webhook_health_summary (#824): it
  # reports reconciliation runs and confirmation retries, not webhook deliveries.

  Background:
    * url baseUrl

  Scenario: Admin can query the health summary
    Given request
      """
      {
        "query": "{ get_sync_health_summary { last_run_at last_run_status last_success_at sync_lag_seconds escrows_not_synced pending_retries dead_letter_retries oldest_pending_retry_age_minutes } }"
      }
      """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data.get_sync_health_summary == '#[1]'
    And match response.data.get_sync_health_summary[0] contains
      """
      {
        last_run_at: '##string',
        last_run_status: '##string',
        last_success_at: '##string',
        sync_lag_seconds: '##number',
        escrows_not_synced: '#number',
        pending_retries: '#number',
        dead_letter_retries: '#number',
        oldest_pending_retry_age_minutes: '##number'
      }
      """

  Scenario: the webhook health summary no longer exists
    Given request
      """
      {
        "query": "{ get_webhook_health_summary { pending_count } }"
      }
      """
    When method POST
    Then status 200
    And match response.errors == '#[1]'
    And match response.errors[0].message contains 'get_webhook_health_summary'

  Scenario: safetrust_user cannot query the health summary
    * header x-hasura-role = 'safetrust_user'
    Given request
      """
      {
        "query": "{ get_sync_health_summary { last_run_status } }"
      }
      """
    When method POST
    Then status 200
    And match response.errors == '#[1]'
    And match response.errors[0].message contains 'get_sync_health_summary'

  Scenario: the summary reports the latest run, the lag since the last success and pending retries
    * def tenant = 'test-sync-health'
    * configure afterScenario =
      """
      function() {
        db.execute("DELETE FROM safetrust.reconciliation_runs WHERE tenant_id = 'test-sync-health'");
        db.execute("DELETE FROM safetrust.escrow_confirmation_retries WHERE tenant_id = 'test-sync-health'");
      }
      """
    # A successful run 30 minutes ago, then a partial run 10 minutes ago that
    # could not confirm 3 escrows.
    * db.execute("INSERT INTO safetrust.reconciliation_runs (tenant_id, started_at, finished_at, status, escrows_checked, escrows_not_synced, transitions_applied, error_count) VALUES ('test-sync-health', NOW() - INTERVAL '31 minutes', NOW() - INTERVAL '30 minutes', 'succeeded', 5, 0, 2, 0), ('test-sync-health', NOW() - INTERVAL '11 minutes', NOW() - INTERVAL '10 minutes', 'partial', 5, 3, 0, 1)")
    # Two retries still retrying (the oldest from 20 minutes ago), one dead letter, one completed.
    * db.execute("INSERT INTO safetrust.escrow_confirmation_retries (tx_hash, escrow_id, escrow_action, status, created_at, tenant_id) VALUES ('testsynchealth1', 'test-sync-health-e1', 'fund', 'retrying', NOW() - INTERVAL '20 minutes', 'test-sync-health')")
    * db.execute("INSERT INTO safetrust.escrow_confirmation_retries (tx_hash, escrow_id, escrow_action, status, created_at, tenant_id) VALUES ('testsynchealth2', 'test-sync-health-e2', 'fund', 'retrying', NOW() - INTERVAL '5 minutes', 'test-sync-health')")
    * db.execute("INSERT INTO safetrust.escrow_confirmation_retries (tx_hash, escrow_id, escrow_action, status, created_at, tenant_id) VALUES ('testsynchealth3', 'test-sync-health-e3', 'fund', 'dead_letter', NOW() - INTERVAL '1 day', 'test-sync-health')")
    * db.execute("INSERT INTO safetrust.escrow_confirmation_retries (tx_hash, escrow_id, escrow_action, status, created_at, tenant_id) VALUES ('testsynchealth4', 'test-sync-health-e4', 'deploy', 'completed', NOW() - INTERVAL '1 day', 'test-sync-health')")
    * text syncHealthQuery =
      """
      SELECT last_run_status,
             (last_success_at < last_run_at)::text AS success_before_last_run,
             (sync_lag_seconds BETWEEN 1790 AND 1900)::text AS lag_is_30_minutes,
             escrows_not_synced::text, pending_retries::text, dead_letter_retries::text,
             (oldest_pending_retry_age_minutes BETWEEN 19.5 AND 21)::text AS oldest_retry_is_20_minutes
        FROM safetrust.get_sync_health_summary('{"x-hasura-role": "host", "x-hasura-tenant-id": "test-sync-health"}'::json)
      """
    * def rows = db.query(syncHealthQuery)
    * match rows == '#[1]'
    * match rows[0] == { last_run_status: 'partial', success_before_last_run: 'true', lag_is_30_minutes: 'true', escrows_not_synced: '3', pending_retries: '2', dead_letter_retries: '1', oldest_retry_is_20_minutes: 'true' }

  Scenario: a tenant with no run yet reports no status and no lag
    * def rows = db.query("SELECT last_run_status, last_success_at, sync_lag_seconds, escrows_not_synced::text FROM safetrust.get_sync_health_summary('{\"x-hasura-role\": \"host\", \"x-hasura-tenant-id\": \"test-sync-health-none\"}'::json)")
    * match rows == '#[1]'
    * match rows[0] == { last_run_status: '#null', last_success_at: '#null', sync_lag_seconds: '#null', escrows_not_synced: '0' }
