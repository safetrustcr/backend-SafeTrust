Feature: Escrow Analytics by Day GraphQL Contract and Edge Cases

Background:
    * url baseUrl
    * header x-hasura-admin-secret = adminSecret
    * configure logPrettyRequest = true
    * configure logPrettyResponse = true

    # Clean test fixtures after completion
    * configure afterScenario = function(){ db.execute(karate.read('file:tests/fixtures/analytics/clean-analytics.sql')); }

Scenario: Contract - getEscrowAnalyticsByDay field names and types
    * db.execute(karate.read('file:tests/fixtures/analytics/seed-analytics-standard.sql'))
    Given request
    """
    {
        "query": "query GetAnalytics($startDate: date!, $endDate: date!, $tenant: String!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: $tenant}) { day lifecycle_events escrows_funded escrows_released escrows_disputed escrows_resolved last_active_users escrows_created cohort_active_escrows cohort_active_value_usdc } }",
        "variables": {
            "startDate": "2026-10-01",
            "endDate": "2026-10-05",
            "tenant": "test-ana-safetrust"

        }
    }
    """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data != null
    And match response.data.getEscrowAnalyticsByDay == '#array'
    And assert response.data.getEscrowAnalyticsByDay.length == 5
    # Verify field types per row
    And match each response.data.getEscrowAnalyticsByDay contains
    """
    {
        day: '#regex ^\\d{4}-\\d{2}-\\d{2}$',
        lifecycle_events: '#number',
        escrows_funded: '#number',
        escrows_released: '#number',
        escrows_disputed: '#number',
        escrows_resolved: '#number',
        last_active_users: '#number',
        escrows_created: '#number',
        cohort_active_escrows: '#number',
        cohort_active_value_usdc: '#number'
    }
    """
    # Verify baseline metrics per docs/analytics/metrics.md (#824 definitions).
    # The unprocessed initialize claim on 2026-10-01 is not a change and is not counted.
    And match response.data.getEscrowAnalyticsByDay[0] == { day: '2026-10-01', lifecycle_events: 2, escrows_funded: 1, escrows_released: 0, escrows_disputed: 0, escrows_resolved: 0, last_active_users: 1, escrows_created: 1, cohort_active_escrows: 1, cohort_active_value_usdc: 1000 }
    And match response.data.getEscrowAnalyticsByDay[1] == { day: '2026-10-02', lifecycle_events: 3, escrows_funded: 1, escrows_released: 0, escrows_disputed: 0, escrows_resolved: 0, last_active_users: 2, escrows_created: 1, cohort_active_escrows: 1, cohort_active_value_usdc: 500 }
    And match response.data.getEscrowAnalyticsByDay[2] == { day: '2026-10-03', lifecycle_events: 0, escrows_funded: 0, escrows_released: 0, escrows_disputed: 0, escrows_resolved: 0, last_active_users: 0, escrows_created: 1, cohort_active_escrows: 1, cohort_active_value_usdc: 750 }
    And match response.data.getEscrowAnalyticsByDay[3] == { day: '2026-10-04', lifecycle_events: 1, escrows_funded: 0, escrows_released: 1, escrows_disputed: 0, escrows_resolved: 0, last_active_users: 0, escrows_created: 1, cohort_active_escrows: 0, cohort_active_value_usdc: 0 }
    And match response.data.getEscrowAnalyticsByDay[4] == { day: '2026-10-05', lifecycle_events: 1, escrows_funded: 0, escrows_released: 0, escrows_disputed: 1, escrows_resolved: 0, last_active_users: 0, escrows_created: 2, cohort_active_escrows: 0, cohort_active_value_usdc: 0 }

Scenario: Diagram 1 - Zero-filled days when no events exist in range
    * db.execute(karate.read('file:tests/fixtures/analytics/seed-zero-fill.sql'))
    Given request
    """
    {
        "query": "query GetZeroFill($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"safetrust\"}) { day lifecycle_events escrows_funded escrows_released escrows_disputed escrows_resolved last_active_users escrows_created cohort_active_escrows cohort_active_value_usdc } }",
        "variables": {
            "startDate": "2035-01-01",
            "endDate": "2035-01-05"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data != null
    And match response.data.getEscrowAnalyticsByDay == '#[5]'
    # Ensure all days are present, all counts are 0, and no null values exist
    And match each response.data.getEscrowAnalyticsByDay contains { lifecycle_events: 0, escrows_funded: 0, escrows_released: 0, escrows_disputed: 0, escrows_resolved: 0, last_active_users: 0, escrows_created: 0, cohort_active_escrows: 0, cohort_active_value_usdc: 0 }
    And match response.data.getEscrowAnalyticsByDay[0].day == '2035-01-01'
    And match response.data.getEscrowAnalyticsByDay[4].day == '2035-01-05'

Scenario: Reconciliation transitions - each escrow metric counts its transition on the day it was applied
    * db.execute(karate.read('file:tests/fixtures/analytics/seed-reconciliation-transitions.sql'))
    Given request
    """
    {
        "query": "query GetTransitions($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"safetrust\"}) { day lifecycle_events escrows_funded escrows_released escrows_disputed escrows_resolved escrows_created cohort_active_escrows } }",
        "variables": {
            "startDate": "2026-10-12",
            "endDate": "2026-10-14"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data.getEscrowAnalyticsByDay == '#[3]'
    # The legacy duplicate delivery (processed = false) on 2026-10-12 is not counted.
    And match response.data.getEscrowAnalyticsByDay[0] == { day: '2026-10-12', lifecycle_events: 2, escrows_funded: 2, escrows_released: 0, escrows_disputed: 0, escrows_resolved: 0, escrows_created: 2, cohort_active_escrows: 0 }
    And match response.data.getEscrowAnalyticsByDay[1] == { day: '2026-10-13', lifecycle_events: 1, escrows_funded: 0, escrows_released: 0, escrows_disputed: 1, escrows_resolved: 0, escrows_created: 0, cohort_active_escrows: 0 }
    And match response.data.getEscrowAnalyticsByDay[2] == { day: '2026-10-14', lifecycle_events: 2, escrows_funded: 0, escrows_released: 1, escrows_disputed: 0, escrows_resolved: 1, escrows_created: 0, cohort_active_escrows: 0 }

Scenario: Diagram 1 - Multi-asset escrow aggregation (USDC single-asset policy)
    * db.execute(karate.read('file:tests/fixtures/analytics/seed-multi-asset.sql'))
    Given request
    """
    {
        "query": "query GetMultiAsset($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"test-ana-safetrust\"}) { day cohort_active_escrows cohort_active_value_usdc } }",

        "variables": {
            "startDate": "2026-10-15",
            "endDate": "2026-10-15"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data != null
    And match response.data.getEscrowAnalyticsByDay == '#[1]'
    # 2 active escrows (funded USDC 500 + active XLM 250), single-asset USDC value = 500
    And match response.data.getEscrowAnalyticsByDay[0] == { day: '2026-10-15', cohort_active_escrows: 2, cohort_active_value_usdc: 500 }

Scenario: Diagram 3 - Inverted date range (start > end) returns validation error
    Given request
    """
    {
        "query": "query InvertedRange($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"safetrust\"}) { day lifecycle_events } }",
        "variables": {
            "startDate": "2026-10-15",
            "endDate": "2026-10-01"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors != null
    And match response.errors[0].message contains 'must not be before'

Scenario: Diagram 3 - Oversized date range (> 366 days) returns validation error
    Given request
    """
    {
        "query": "query OversizedRange($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"safetrust\"}) { day lifecycle_events } }",
        "variables": {
            "startDate": "2025-01-01",
            "endDate": "2026-02-15"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors != null
    And match response.errors[0].message contains 'must not exceed'

Scenario: Diagram 3 - Timezone boundary day buckets (midnight UTC vs CR)
    * db.execute(karate.read('file:tests/fixtures/analytics/seed-boundary-ranges.sql'))
    Given request
    """
    {
        "query": "query TimezoneBoundary($startDate: date!, $endDate: date!) { getEscrowAnalyticsByDay(args: {p_start_date: $startDate, p_end_date: $endDate, p_tenant_id: \"safetrust\"}) { day lifecycle_events escrows_funded cohort_active_escrows cohort_active_value_usdc } }",
        "variables": {
            "startDate": "2026-10-20",
            "endDate": "2026-10-21"
        }
    }
    """
    When method POST
    Then status 200
    And match response.errors == '#notpresent'
    And match response.data != null
    And match response.data.getEscrowAnalyticsByDay == '#[2]'
    # Day 1: 2026-10-20 (change applied at 23:30:00 UTC)
    And match response.data.getEscrowAnalyticsByDay[0] == { day: '2026-10-20', lifecycle_events: 1, escrows_funded: 1, cohort_active_escrows: 1, cohort_active_value_usdc: 100 }
    # Day 2: 2026-10-21 (change applied at 00:30:00 UTC)
    And match response.data.getEscrowAnalyticsByDay[1] == { day: '2026-10-21', lifecycle_events: 1, escrows_funded: 1, cohort_active_escrows: 1, cohort_active_value_usdc: 200 }
