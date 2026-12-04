-- Migration: analytics after polling (#824)
--
-- Since #769, Trustless Work callbacks are gone: escrow status changes are
-- applied by the backend (initialize, milestone approval) and by the
-- reconciliation job, which records each applied transition as one processed
-- row in trustless_work_webhook_events, in the same transaction as the status
-- update. The table keeps its name (renaming it is left to #749); what changes
-- is what the analytics read from it:
--
--   get_escrow_analytics_by_day
--     webhook_records  -> removed (counted webhook deliveries, which no longer exist)
--     processed_events -> removed (same rows as lifecycle_events now)
--     lifecycle_events -> processed event rows, bucketed by processed_at
--     + escrows_funded, escrows_released, escrows_disputed, escrows_resolved
--
--   get_webhook_health_summary -> get_sync_health_summary
--     reports reconciliation runs and confirmation retries instead of
--     webhook deliveries, from the new safetrust.reconciliation_runs table.
--
-- Metric definitions: docs/analytics/metrics.md.

-- ── Reconciliation runs ───────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS safetrust.reconciliation_runs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           VARCHAR(255) NOT NULL,
  started_at          TIMESTAMPTZ NOT NULL,
  finished_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status              VARCHAR(20) NOT NULL,
  escrows_checked     INTEGER NOT NULL DEFAULT 0,
  escrows_not_synced  INTEGER NOT NULL DEFAULT 0,
  transitions_applied INTEGER NOT NULL DEFAULT 0,
  error_count         INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT reconciliation_runs_status_check
    CHECK (status IN ('succeeded', 'partial', 'failed')),
  CONSTRAINT reconciliation_runs_counts_check
    CHECK (escrows_checked >= 0 AND escrows_not_synced >= 0
           AND transitions_applied >= 0 AND error_count >= 0),
  CONSTRAINT reconciliation_runs_time_check
    CHECK (finished_at >= started_at)
);

COMMENT ON TABLE safetrust.reconciliation_runs
  IS 'One row per tenant per reconciliation sync; read by get_sync_health_summary()';

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_tenant_finished
  ON safetrust.reconciliation_runs (tenant_id, finished_at DESC);

DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook') THEN
    EXECUTE 'GRANT SELECT, INSERT ON safetrust.reconciliation_runs TO webhook'; -- security-reviewed: the sync job only appends run rows
  ELSE
    RAISE NOTICE 'role webhook does not exist — skipping reconciliation_runs privileges';
  END IF;
END;
$migration$;

-- ── get_escrow_analytics_by_day ───────────────────────────────────────────────

-- Return-type tables are never written to, so they are rebuilt rather than
-- altered; the function that depends on the row type goes first.
DROP FUNCTION IF EXISTS safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR);
DROP TABLE IF EXISTS safetrust.escrow_analytics_by_day;

CREATE TABLE safetrust.escrow_analytics_by_day (
  day                      DATE,
  lifecycle_events         BIGINT,
  escrows_funded           BIGINT,
  escrows_released         BIGINT,
  escrows_disputed         BIGINT,
  escrows_resolved         BIGINT,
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
SET search_path = safetrust, public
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
  -- Applied status changes. Every writer (initialize, milestone approval,
  -- reconciliation) inserts one row per change and marks it processed in the
  -- same transaction; a rolled-back change leaves no row. Rows that were never
  -- processed (an initialize claim that failed part-way, or a duplicate
  -- delivery from the webhook era) are not changes and are not counted.
  events_by_day AS (
    SELECT
      (processed_at AT TIME ZONE 'UTC')::date AS day,
      COUNT(*) AS lifecycle_events,
      COUNT(DISTINCT contract_id) FILTER (WHERE event_type = 'escrow.funded')    AS escrows_funded,
      COUNT(DISTINCT contract_id) FILTER (WHERE event_type = 'funds.released')   AS escrows_released,
      COUNT(DISTINCT contract_id) FILTER (WHERE event_type = 'dispute.raised')   AS escrows_disputed,
      COUNT(DISTINCT contract_id) FILTER (WHERE event_type = 'dispute.resolved') AS escrows_resolved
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
    COALESCE(e.lifecycle_events, 0)           AS lifecycle_events,
    COALESCE(e.escrows_funded, 0)             AS escrows_funded,
    COALESCE(e.escrows_released, 0)           AS escrows_released,
    COALESCE(e.escrows_disputed, 0)           AS escrows_disputed,
    COALESCE(e.escrows_resolved, 0)           AS escrows_resolved,
    COALESCE(u.last_active_users, 0)          AS last_active_users,
    COALESCE(ec.escrows_created, 0)           AS escrows_created,
    COALESCE(ec.cohort_active_escrows, 0)     AS cohort_active_escrows,
    COALESCE(ec.cohort_active_value_usdc, 0)  AS cohort_active_value_usdc
  FROM date_series ds
  LEFT JOIN events_by_day e   ON e.day  = ds.day
  LEFT JOIN users_by_day u    ON u.day  = ds.day
  LEFT JOIN escrows_by_day ec ON ec.day = ds.day
  ORDER BY ds.day ASC;
END;
$$;

COMMENT ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR)
  IS 'Daily escrow analytics time series (UTC day buckets); metric definitions in docs/analytics/metrics.md';

REVOKE ALL PRIVILEGES ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION safetrust.get_escrow_analytics_by_day(DATE, DATE, VARCHAR) TO hasura, webhook, postgres; -- security-reviewed: same service roles as 1796000000002

-- ── get_webhook_health_summary -> get_sync_health_summary ─────────────────────

DROP FUNCTION IF EXISTS safetrust.get_webhook_health_summary(JSON);
DROP FUNCTION IF EXISTS safetrust.get_webhook_health_summary(JSONB);
DROP VIEW IF EXISTS safetrust.webhook_health_summary;

CREATE OR REPLACE VIEW safetrust.sync_health_summary AS
SELECT
  NULL::TIMESTAMPTZ AS last_run_at,
  NULL::TEXT        AS last_run_status,
  NULL::TIMESTAMPTZ AS last_success_at,
  NULL::BIGINT      AS sync_lag_seconds,
  NULL::BIGINT      AS escrows_not_synced,
  NULL::BIGINT      AS pending_retries,
  NULL::BIGINT      AS dead_letter_retries,
  NULL::NUMERIC     AS oldest_pending_retry_age_minutes
WHERE FALSE;

COMMENT ON VIEW safetrust.sync_health_summary
  IS 'Hasura return type for get_sync_health_summary(); the view itself contains no rows';

-- Hasura requires the session argument to be `json`, not `jsonb`
-- (see 1793200000000_fix_webhook_health_summary_session_arg).
CREATE OR REPLACE FUNCTION safetrust.get_sync_health_summary(hasura_session JSON DEFAULT NULL)
RETURNS SETOF safetrust.sync_health_summary
LANGUAGE plpgsql
STABLE
SET search_path = safetrust, public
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
  WITH scoped_runs AS (
    SELECT *
    FROM safetrust.reconciliation_runs
    WHERE session_role = 'admin' OR tenant_id = session_tenant_id
  ),
  -- The most recent run of each tenant in scope.
  latest_run AS (
    SELECT DISTINCT ON (tenant_id) tenant_id, finished_at, status, escrows_not_synced
    FROM scoped_runs
    ORDER BY tenant_id, finished_at DESC
  ),
  latest_success AS (
    SELECT tenant_id, MAX(finished_at) AS last_success_at
    FROM scoped_runs
    WHERE status = 'succeeded'
    GROUP BY tenant_id
  ),
  -- Across tenants, report the worst case: the worst latest status, and the
  -- oldest last success (NULL while any tenant has never fully succeeded).
  run_summary AS (
    SELECT
      MAX(lr.finished_at) AS last_run_at,
      CASE
        WHEN COUNT(*) = 0 THEN NULL
        WHEN bool_or(lr.status = 'failed') THEN 'failed'
        WHEN bool_or(lr.status = 'partial') THEN 'partial'
        ELSE 'succeeded'
      END AS last_run_status,
      CASE
        WHEN COUNT(*) = 0 OR bool_or(ls.last_success_at IS NULL) THEN NULL
        ELSE MIN(ls.last_success_at)
      END AS last_success_at,
      COALESCE(SUM(lr.escrows_not_synced), 0)::BIGINT AS escrows_not_synced
    FROM latest_run lr
    LEFT JOIN latest_success ls USING (tenant_id)
  ),
  retry_summary AS (
    SELECT
      COUNT(*) FILTER (WHERE status = 'retrying')    AS pending_retries,
      COUNT(*) FILTER (WHERE status = 'dead_letter') AS dead_letter_retries,
      MIN(created_at) FILTER (WHERE status = 'retrying') AS oldest_pending_retry_at
    FROM safetrust.escrow_confirmation_retries
    WHERE session_role = 'admin' OR tenant_id = session_tenant_id
  )
  SELECT
    run_summary.last_run_at,
    run_summary.last_run_status,
    run_summary.last_success_at,
    FLOOR(
      EXTRACT(EPOCH FROM (statement_timestamp() - run_summary.last_success_at))
    )::BIGINT AS sync_lag_seconds,
    run_summary.escrows_not_synced,
    retry_summary.pending_retries,
    retry_summary.dead_letter_retries,
    ROUND(
      (EXTRACT(EPOCH FROM (statement_timestamp() - retry_summary.oldest_pending_retry_at)) / 60)::NUMERIC,
      2
    ) AS oldest_pending_retry_age_minutes
  FROM run_summary
  CROSS JOIN retry_summary;
END;
$$;

COMMENT ON FUNCTION safetrust.get_sync_health_summary(JSON)
  IS 'Admin reconciliation and confirmation-retry health; non-admin results are restricted to their verified session tenant';

REVOKE ALL PRIVILEGES ON FUNCTION safetrust.get_sync_health_summary(JSON) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION safetrust.get_sync_health_summary(JSON) TO hasura, webhook, postgres; -- security-reviewed: same service roles as 1796000000002
