Feature: Escrow analytics metric semantics (ANA-03, #824)

# Pins the definitions in docs/analytics/metrics.md. Fixtures use 2002 dates
# and ana03- contract ids so they never overlap other features' data.

Background:
    * url baseUrl
    * header x-hasura-role = 'host'
    * eval db.execute("DELETE FROM safetrust.trustless_work_webhook_events WHERE contract_id LIKE 'ana03-%'")
    * eval db.execute("DELETE FROM safetrust.trustless_work_escrows WHERE contract_id LIKE 'ana03-%'")
    # Remove the fixtures when the feature ends: reconciliation syncs every
    # tenant that owns escrow rows, so leftover ana03-tenant escrows would be
    # counted by the reconciliation features that run later.
    * configure afterFeature = function(){ db.execute("DELETE FROM safetrust.trustless_work_webhook_events WHERE contract_id LIKE 'ana03-%'"); db.execute("DELETE FROM safetrust.trustless_work_escrows WHERE contract_id LIKE 'ana03-%'") }
    # Applied changes (processed rows), bucketed by processed_at:
    #   day 1: k1 initialized (plus an unprocessed claim, not counted)
    #   day 2: k1 funded (row created on day 1, applied on day 2), k2 funded
    #   day 3: k2 disputed and resolved, k1 released
    # x1 belongs to another tenant and is never counted here.
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k1', 'escrow.initialized', 'ana03-ev1', '{}', true, '2002-01-01 22:00+00', '2002-01-01 22:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k1', 'escrow.initialized', 'ana03-ev2', '{}', false, NULL, '2002-01-01 23:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k1', 'escrow.funded', 'ana03-ev3', '{}', true, '2002-01-02 02:00+00', '2002-01-01 23:59+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k2', 'escrow.funded', 'ana03-ev4', '{}', true, '2002-01-02 05:00+00', '2002-01-02 05:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k2', 'dispute.raised', 'ana03-ev5', '{}', true, '2002-01-03 06:00+00', '2002-01-03 06:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k2', 'dispute.resolved', 'ana03-ev6', '{}', true, '2002-01-03 07:00+00', '2002-01-03 07:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-k1', 'funds.released', 'ana03-ev7', '{}', true, '2002-01-03 08:00+00', '2002-01-03 08:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_webhook_events (contract_id, event_type, event_identity, payload, processed, processed_at, created_at, tenant_id) VALUES ('ana03-x1', 'escrow.funded', 'ana03-ev8', '{}', true, '2002-01-02 05:00+00', '2002-01-02 05:00+00', 'ana03-other-tenant')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e1', 'm', 'a', 'r', 'single_release', 'funded', 'USDC', 100, '2002-01-02 10:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e2', 'm', 'a', 'r', 'single_release', 'active', 'XLM', 999, '2002-01-02 11:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e3', 'm', 'a', 'r', 'single_release', 'completed', 'USDC', 50, '2002-01-02 12:00+00', 'safetrust')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e4', 'm', 'a', 'r', 'single_release', 'resolved', 'USDC', 7, '2002-01-03 12:00+00', 'ana03-tenant')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e5', 'm', 'a', 'r', 'single_release', 'cancelled', 'USDC', 1000, '2002-01-03 12:00+00', 'ana03-tenant')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e6', 'm', 'a', 'r', 'single_release', 'pending_funding', 'USDC', 3, '2002-01-03 13:00+00', 'ana03-tenant')")
    * eval db.execute("INSERT INTO safetrust.trustless_work_escrows (contract_id, marker, approver, releaser, escrow_type, status, asset_code, amount, created_at, tenant_id) VALUES ('ana03-e7', 'm', 'a', 'r', 'single_release', 'funded', 'XLM', 500, '2002-01-03 14:00+00', 'ana03-tenant')")
    * text analyticsQuery =
    """
    query GetEscrowAnalytics($start_date: date!, $end_date: date!, $tenant_id: String!) {
      getEscrowAnalyticsByDay(args: { p_start_date: $start_date, p_end_date: $end_date, p_tenant_id: $tenant_id }) {
        day lifecycle_events escrows_funded escrows_released escrows_disputed escrows_resolved escrows_created cohort_active_escrows cohort_active_value_usdc
      }
    }
    """
    Given request { query: '#(analyticsQuery)', variables: { start_date: '2002-01-01', end_date: '2002-01-03', tenant_id: 'safetrust' } }
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    * def rows = response.data.getEscrowAnalyticsByDay
    And match rows == '#[3]'

Scenario: lifecycle_events counts each applied change once, on the UTC day it was applied
    And match karate.map(rows, function(r){ return r.lifecycle_events }) == [1, 2, 3]

Scenario: escrows_funded, escrows_released, escrows_disputed and escrows_resolved count their transitions
    And match karate.map(rows, function(r){ return r.escrows_funded }) == [0, 2, 0]
    And match karate.map(rows, function(r){ return r.escrows_released }) == [0, 0, 1]
    And match karate.map(rows, function(r){ return r.escrows_disputed }) == [0, 0, 1]
    And match karate.map(rows, function(r){ return r.escrows_resolved }) == [0, 0, 1]

Scenario: escrow metrics are creation-cohort counts and value is USDC only
    And match rows[1] contains { escrows_created: 3, cohort_active_escrows: 2, cohort_active_value_usdc: 100 }
    And match rows[2] contains { escrows_created: 0, cohort_active_escrows: 0, cohort_active_value_usdc: 0 }

Scenario: status summary includes resolved and excludes cancelled and non-USDC value
    * header x-hasura-role = 'admin'
    Given request { query: "{ safetrust_get_escrow_status_summary(args: { tenant_id_input: \"ana03-tenant\" }) { total_escrows active_escrows total_value_usdc pending_value_usdc } }" }
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data.safetrust_get_escrow_status_summary[0] == { total_escrows: 4, active_escrows: 1, total_value_usdc: 10, pending_value_usdc: 3 }
