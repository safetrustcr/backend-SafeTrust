-- Reverts 1796100000000_analytics_after_polling: restores the webhook-based
-- get_escrow_analytics_by_day and get_webhook_health_summary exactly as
-- 1793100000000 and 1793200000000 defined them, and drops reconciliation_runs
-- (its run history is lost).

-- ── get_sync_health_summary -> get_webhook_health_summary ─────────────────────

DROP FUNCTION IF EXISTS safetrust.get_sync_health_summary(JSON);
DROP VIEW IF EXISTS safetrust.sync_health_summary;

CREATE OR REPLACE VIEW safetrust.webhook_health_summary AS
SELECT
  NULL::BIGINT AS pending_count,
  NULL::BIGINT AS failed_count,
  NULL::NUMERIC AS oldest_unprocessed_age_minutes,
  NULL::TIMESTAMPTZ AS last_sync_at,
  NULL::BIGINT AS sync_lag_seconds
WHERE FALSE;

COMMENT ON VIEW safetrust.webhook_health_summary
  IS 'Hasura return type for get_webhook_health_summary(); the view itself contains no rows';

CREATE OR REPLACE FUNCTION safetrust.get_webhook_health_summary(hasura_session JSON DEFAULT NULL)
RETURNS SETOF safetrust.webhook_health_summary
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  session_claims JSONB := COALESCE(
    hasura_session::jsonb,
    NULLIF(current_setting('hasura.user', TRUE), '')::JSONB,
    '{}'::JSONB
  );
  session_role TEXT := session_claims ->> 'x-hasura-role';
  session_tenant_id TEXT := NULLIF(session_claims ->> 'x-hasura-tenant-id', '');
BEGIN
  IF session_role IS DISTINCT FROM 'admin' AND session_tenant_id IS NULL THEN
    RAISE EXCEPTION 'A verified x-hasura-tenant-id session claim is required'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH event_summary AS (
    SELECT
      COUNT(*) FILTER (WHERE processed IS NOT TRUE) AS pending_count,
      COUNT(*) FILTER (WHERE error_message IS NOT NULL) AS failed_count,
      MIN(created_at) FILTER (WHERE processed IS NOT TRUE) AS oldest_unprocessed_at
    FROM safetrust.trustless_work_webhook_events
    WHERE session_role = 'admin' OR tenant_id = session_tenant_id
  ),
  source_updates AS (
    SELECT updated_at
    FROM safetrust.trustless_work_escrows
    WHERE session_role = 'admin' OR tenant_id = session_tenant_id
    UNION ALL
    SELECT updated_at
    FROM safetrust.escrow_transactions
    WHERE session_role = 'admin' OR tenant_id = session_tenant_id
  ),
  latest_source_update AS (
    SELECT MAX(updated_at) AS last_sync_at
    FROM source_updates
  )
  SELECT
    event_summary.pending_count,
    event_summary.failed_count,
    ROUND(
      (EXTRACT(EPOCH FROM (statement_timestamp() - event_summary.oldest_unprocessed_at)) / 60)::NUMERIC,
      2
    ) AS oldest_unprocessed_age_minutes,
    latest_source_update.last_sync_at,
    FLOOR(
      EXTRACT(EPOCH FROM (statement_timestamp() - latest_source_update.last_sync_at))
    )::BIGINT AS sync_lag_seconds
  FROM event_summary
  CROSS JOIN latest_source_update;
END;
$$;

COMMENT ON FUNCTION safetrust.get_webhook_health_summary(JSON)
  IS 'Admin health summary; non-admin results are restricted to their verified session tenant';

ALTER FUNCTION safetrust.get_webhook_health_summary(JSON) SET search_path = safetrust, public;
REVOKE ALL PRIVILEGES ON FUNCTION safetrust.get_webhook_health_summary(JSON) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION safetrust.get_webhook_health_summary(JSON) TO hasura, webhook, postgres; -- security-reviewed: same service roles as 1796000000002

-- ── get_escrow_analytics_by_day ───────────────────────────────────────────────

DROP FUNCTION IF EXISTS safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR);
DROP TABLE IF EXISTS safetrust.escrow_analytics_by_day;

CREATE TABLE safetrust.escrow_analytics_by_day (
  day                      DATE,
  webhook_records          BIGINT,
  lifecycle_events         BIGINT,
  processed_events         BIGINT,
  last_active_users        BIGINT,
  escrows_created          BIGINT,
  cohort_active_escrows    BIGINT,
  cohort_active_value_usdc NUMERIC
);

COMMENT ON TABLE safetrust.escrow_analytics_by_day
  IS 'Return type table for get_escrow_analytics_by_day() — never written to directly';

CREATE OR REPLACE FUNCTION safetrust.get_escrow_analytics_by_day(
  p_start_date DATE,
  p_end_date   DATE,
  p_tenant_id  VARCHAR(255)
)
RETURNS SETOF safetrust.escrow_analytics_by_day
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  range_start TIMESTAMPTZ;
  range_end   TIMESTAMPTZ;
  v_hasura_user JSON;
  v_role TEXT;
  v_session_tenant TEXT;
  v_target_tenant TEXT;
BEGIN
  IF p_start_date IS NULL OR p_end_date IS NULL OR NULLIF(btrim(p_tenant_id), '') IS NULL THEN
    RAISE EXCEPTION 'p_start_date, p_end_date and p_tenant_id are required'
      USING ERRCODE = '22004';
  END IF;

  IF p_end_date < p_start_date THEN
    RAISE EXCEPTION 'p_end_date (%) must not be before p_start_date (%)', p_end_date, p_start_date
      USING ERRCODE = '22023';
  END IF;

  IF p_end_date - p_start_date > 366 THEN
    RAISE EXCEPTION 'date range must not exceed 366 days'
      USING ERRCODE = '22023';
  END IF;

  range_start := p_start_date::timestamp AT TIME ZONE 'UTC';
  range_end   := (p_end_date + 1)::timestamp AT TIME ZONE 'UTC';

  BEGIN
    v_hasura_user := NULLIF(current_setting('hasura.user', true), '')::json;
  EXCEPTION WHEN OTHERS THEN
    v_hasura_user := NULL;
  END;

  IF v_hasura_user IS NOT NULL THEN
    v_role := v_hasura_user ->> 'x-hasura-role';
    v_session_tenant := v_hasura_user ->> 'x-hasura-tenant-id';
  END IF;

  -- Non-admin roles (such as host) are strictly restricted to their authenticated session tenant.
  IF v_role IS NOT NULL AND v_role <> 'admin' AND v_session_tenant IS NOT NULL THEN
    IF p_tenant_id IS NOT NULL AND p_tenant_id <> v_session_tenant THEN
      v_target_tenant := '__isolated_unauthorized__';
    ELSE
      v_target_tenant := v_session_tenant;
    END IF;
  ELSE
    v_target_tenant := p_tenant_id;
  END IF;

  RETURN QUERY
  WITH date_series AS (
    SELECT generate_series(p_start_date, p_end_date, INTERVAL '1 day')::date AS day
  ),
  -- Every stored webhook row, duplicates and redeliveries included.
  records_by_day AS (
    SELECT
      (created_at AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS webhook_records
    FROM safetrust.trustless_work_webhook_events
    WHERE tenant_id = v_target_tenant
      AND created_at >= range_start
      AND created_at <  range_end
    GROUP BY 1
  ),
  -- One lifecycle event per (contract_id, event_type), the key the webhook
  -- handler deduplicates on, counted on the day it was first received.
  -- Rows without a contract_id cannot be deduplicated and count individually.
  lifecycle_first_seen AS (
    SELECT MIN(created_at) AS first_received_at
    FROM safetrust.trustless_work_webhook_events
    WHERE tenant_id = v_target_tenant
      AND created_at < range_end
    GROUP BY COALESCE(contract_id, id::text), event_type
  ),
  lifecycle_by_day AS (
    SELECT
      (first_received_at AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS lifecycle_events
    FROM lifecycle_first_seen
    WHERE first_received_at >= range_start
    GROUP BY 1
  ),
  -- Bucketed by when processing succeeded, so a late retry adds to the day it
  -- succeeded instead of rewriting the day the webhook arrived.
  processed_by_day AS (
    SELECT
      (processed_at AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS processed_events
    FROM safetrust.trustless_work_webhook_events
    WHERE tenant_id = v_target_tenant
      AND processed = true
      AND processed_at >= range_start
      AND processed_at <  range_end
    GROUP BY 1
  ),
  -- users.last_seen is mutable: a user is counted only on their most recent
  -- activity day and moves forward when they return. safetrust.users is
  -- tenant-scoped by schema and has no tenant_id column.
  users_by_day AS (
    SELECT
      (last_seen AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS last_active_users
    FROM safetrust.users
    WHERE last_seen >= range_start
      AND last_seen <  range_end
    GROUP BY 1
  ),
  -- Creation cohort: escrows created on the day, and how many of that cohort
  -- are active now. Not a point-in-time count of active escrows.
  escrows_by_day AS (
    SELECT
      (created_at AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS escrows_created,
      COUNT(*) FILTER (
        WHERE status IN ('funded', 'active', 'milestone_approved')
      ) AS cohort_active_escrows,
      COALESCE(SUM(amount) FILTER (
        WHERE status IN ('funded', 'active', 'milestone_approved')
          AND asset_code = 'USDC'
      ), 0)::numeric AS cohort_active_value_usdc
    FROM safetrust.trustless_work_escrows
    WHERE tenant_id = v_target_tenant
      AND created_at >= range_start
      AND created_at <  range_end
    GROUP BY 1
  )
  SELECT
    ds.day,
    COALESCE(r.webhook_records, 0)            AS webhook_records,
    COALESCE(l.lifecycle_events, 0)           AS lifecycle_events,
    COALESCE(p.processed_events, 0)           AS processed_events,
    COALESCE(u.last_active_users, 0)          AS last_active_users,
    COALESCE(ec.escrows_created, 0)           AS escrows_created,
    COALESCE(ec.cohort_active_escrows, 0)     AS cohort_active_escrows,
    COALESCE(ec.cohort_active_value_usdc, 0)  AS cohort_active_value_usdc
  FROM date_series ds
  LEFT JOIN records_by_day r   ON r.day  = ds.day
  LEFT JOIN lifecycle_by_day l ON l.day  = ds.day
  LEFT JOIN processed_by_day p ON p.day  = ds.day
  LEFT JOIN users_by_day u     ON u.day  = ds.day
  LEFT JOIN escrows_by_day ec  ON ec.day = ds.day
  ORDER BY ds.day ASC;
END;
$$;

COMMENT ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR)
  IS 'Daily escrow analytics time series (UTC day buckets); metric definitions in docs/analytics/metrics.md';

ALTER FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR) SET search_path = safetrust, public;
REVOKE ALL PRIVILEGES ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR) TO hasura, webhook, postgres; -- security-reviewed: same service roles as 1796000000002

-- ── Reconciliation runs ───────────────────────────────────────────────────────

DROP TABLE IF EXISTS safetrust.reconciliation_runs;
