# SafeTrust Analytics: Hasura Console Runbook & Verification Guide

This runbook provides step-by-step procedures to inspect, verify, and test the SafeTrust analytics functions and their Hasura GraphQL contract.

---

## 1. Scope & System Architecture

The SafeTrust Analytics Dashboard depends on two PostgreSQL functions exposed as GraphQL query roots:
- `safetrust.get_escrow_analytics_by_day` (exposed as `getEscrowAnalyticsByDay`): Generates a contiguous daily time-series of applied escrow status changes (`lifecycle_events`, and per transition `escrows_funded`, `escrows_released`, `escrows_disputed`, `escrows_resolved`), last-active users, and cohort active escrows/USDC value over a specified date range.
- `safetrust.get_escrow_status_summary` (exposed as `safetrust_get_escrow_status_summary`): Aggregates lifecycle counts (`total_escrows`, `active_escrows`, `completed_escrows`, `disputed_escrows`) and USDC values (`total_value_usdc`, `pending_value_usdc`) for dashboard metric cards.

Operators also use a third, admin-only function:
- `safetrust.get_sync_health_summary` (exposed as `get_sync_health_summary`): Reports the latest reconciliation run, the lag since the last successful run, escrows the latest run couldn't confirm, and pending and dead-letter confirmation retries. It replaced `get_webhook_health_summary` in #824.

Escrow status changes are stored as one processed row each in `safetrust.trustless_work_webhook_events`, written by escrow initialization, milestone approval and the 15-minute reconciliation job. Definitions: [metrics.md](metrics.md).

```
┌─────────────────────────────────┐
│   SafeTrust Frontend Dashboard  │ (useAnalyticsData hook, 60s polling)
└────────────────┬────────────────┘
                 │ GraphQL POST (query_root)
┌────────────────▼────────────────┐
│      Hasura GraphQL Engine      │ (Role-based access & argument mapping)
└────────────────┬────────────────┘
                 │ SQL SETOF Function Invocation
┌────────────────▼────────────────┐
│      PostgreSQL (safetrust)     │
│  - get_escrow_analytics_by_day  │
│  - get_escrow_status_summary    │
│  - get_sync_health_summary      │
└─────────────────────────────────┘
```

> [!IMPORTANT]
> **Environment Restriction**: All verification steps, queries, and integration tests documented here MUST be run against a **migrated local instance** (via Docker Compose / `bin/start` / `docker-compose-test.yml`), **never** against a production Cloud endpoint.

---

## 2. Test Framework Selection: Karate

### Framework Evaluation
| Framework | Evaluation & Rationale | Selected? |
| :--- | :--- | :---: |
| **Karate** | **Existing pattern** in `tests/karate/features/hotels/top_rooms_function.feature`. Natively handles GraphQL HTTP POSTs, JSON schema assertions, role impersonation headers (`x-hasura-role`), and direct database fixture seeding via JDBC (`db.execute`). Runs inside Docker Compose without extra host dependencies. | **Yes (Chosen)** |
| **pgTAP** | Unit tests SQL inside Postgres, but cannot validate Hasura metadata tracking, GraphQL schema generation, or GraphQL HTTP role rejection. | No |
| **Node.js Integration** | Capable of HTTP and DB queries, but introduces duplicate test runner infrastructure alongside the existing Karate suite. | No |

**Decision**: We use **Karate** to remain 100% consistent with the existing hotel ranking test suite and to validate both the database layer and the GraphQL engine contract in a single test run.

---

## 3. Local Environment Setup

1. Start the local stack with the required tenants (`safetrust` and `hotel_industry`):
   ```bash
   bin/start safetrust hotel_industry
   ```
2. Alternatively, for automated tests, run the test compose stack:
   ```bash
   bin/test
   ```
3. Open the Hasura Console locally:
   - When running `bin/start`: navigate to `http://localhost:8080/console` (Admin Secret: enter the actual value of `HASURA_ADMIN_SECRET` from `.env`; do not enter the variable name itself).
   - When running the CLI test container: navigate to `http://localhost:9696`.

---

## 4. GraphQL Introspection Query

Run this introspection query in the Hasura Console GraphiQL tab or via `curl` to verify that both analytics query roots are registered with their expected arguments and return types.

```graphql
# 1. Query root field verification
query IntrospectAnalyticsRoots {
  __schema {
    queryType {
      fields {
        name
        description
        args {
          name
          type {
            name
            kind
            ofType {
              name
              kind
            }
          }
        }
        type {
          name
          kind
          ofType {
            name
            kind
          }
        }
      }
    }
  }
}

# 2. Targeted type introspection for analytics return types
query IntrospectAnalyticsTypes {
  analyticsByDay: __type(name: "escrow_analytics_by_day") {
    name
    kind
    fields {
      name
      type {
        name
        kind
      }
    }
  }
  statusSummary: __type(name: "escrow_status_summary") {
    name
    kind
    fields {
      name
      type {
        name
        kind
      }
    }
  }
}
```

### Expected Introspection Responses

#### Root Fields (`IntrospectAnalyticsRootFields`)
```json
{
  "data": {
    "__schema": {
      "queryType": {
        "fields": [
          {
            "name": "getEscrowAnalyticsByDay",
            "args": [
              { "name": "args" }
            ],
            "type": {
              "name": null,
              "kind": "LIST",
              "ofType": {
                "name": "escrow_analytics_by_day",
                "kind": "OBJECT"
              }
            }
          },
          {
            "name": "safetrust_get_escrow_status_summary",
            "args": [
              { "name": "args" }
            ],
            "type": {
              "name": null,
              "kind": "LIST",
              "ofType": {
                "name": "escrow_status_summary",
                "kind": "OBJECT"
              }
            }
          }
        ]
      }
    }
  }
}
```

#### Return Object Types (`IntrospectAnalyticsTypes`)
```json
{
  "data": {
    "analyticsByDay": {
      "name": "escrow_analytics_by_day",
      "kind": "OBJECT",
      "fields": [
        { "name": "day", "type": { "name": "date", "kind": "SCALAR" } },
        { "name": "lifecycle_events", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "escrows_funded", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "escrows_released", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "escrows_disputed", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "escrows_resolved", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "last_active_users", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "escrows_created", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "cohort_active_escrows", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "cohort_active_value_usdc", "type": { "name": "numeric", "kind": "SCALAR" } }
      ]
    },
    "statusSummary": {
      "name": "escrow_status_summary",
      "kind": "OBJECT",
      "fields": [
        { "name": "total_escrows", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "active_escrows", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "completed_escrows", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "disputed_escrows", "type": { "name": "bigint", "kind": "SCALAR" } },
        { "name": "total_value_usdc", "type": { "name": "numeric", "kind": "SCALAR" } },
        { "name": "pending_value_usdc", "type": { "name": "numeric", "kind": "SCALAR" } }
      ]
    }
  }
}
```

---

## 5. SQL Inspection Queries

Execute these queries in the Hasura Console **Data -> SQL** tab or via `psql` to inspect installed function bodies, schemas, and return types.

### A. Verify Installed Function Signatures and Schemas
```sql
SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS arguments,
  pg_get_function_result(p.oid) AS return_type,
  p.provolatile AS volatility
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.proname IN ('get_escrow_analytics_by_day', 'get_escrow_status_summary', 'get_sync_health_summary')
ORDER BY n.nspname, p.proname;
```

### B. View Full Function Source Bodies
```sql
SELECT
  n.nspname || '.' || p.proname AS function_name,
  pg_get_functiondef(p.oid) AS function_definition
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.proname IN ('get_escrow_analytics_by_day', 'get_escrow_status_summary');
```

### C. Verify Return Type Composite Tables
```sql
SELECT
  table_schema,
  table_name,
  column_name,
  data_type
FROM information_schema.columns
WHERE table_name IN ('escrow_analytics_by_day', 'escrow_status_summary')
ORDER BY table_name, ordinal_position;
```

### D. Check Reconciliation and Retry Health
```sql
-- Same row the admin GraphQL root returns.
SELECT * FROM safetrust.get_sync_health_summary('{"x-hasura-role": "admin"}'::json);

-- Recent runs per tenant.
SELECT tenant_id, finished_at, status, escrows_checked, escrows_not_synced,
       transitions_applied, error_count
FROM safetrust.reconciliation_runs
ORDER BY finished_at DESC
LIMIT 20;

-- Status changes applied today, by type.
SELECT event_type, COUNT(*)
FROM safetrust.trustless_work_webhook_events
WHERE processed AND processed_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
GROUP BY event_type;
```

`sync_lag_seconds` above about 900 means the last 15-minute run did not fully
succeed. Check `reconciliation_runs.status` and the webhook logs for
`reconciliation.sync.tenant_failed` or `reconciliation.transition_failed`.

> [!NOTE]
> On a stack created before #824, Hasura still tracks the dropped
> `get_webhook_health_summary` and its view after the migration, so `bin/start`
> reports them as inconsistent metadata. Run `hasura metadata ic drop` once (or
> start a fresh stack) to remove them.

---

## 6. Sample GraphQL Operations per Role

### Role Coverage Matrix
```mermaid
graph LR
  A[safetrust_user role<br/>own tenant] --> B[sees own data only]
  C[safetrust_user role<br/>other tenant arg] --> D[sees own data or authorization error]
  E[anonymous role] --> F[rejected]
  G[admin role] --> H[any tenant permitted]
```

### A. Admin Role (`admin`)
The admin role has unrestricted privileges and can query metrics for any tenant.

**Headers**:
```http
Content-Type: application/json
x-hasura-admin-secret: <HASURA_ADMIN_SECRET>
```

**Query**:
```graphql
query AdminAnalyticsOverview {
  safetrust_get_escrow_status_summary(args: { tenant_id_input: "safetrust" }) {
    total_escrows
    active_escrows
    completed_escrows
    disputed_escrows
    total_value_usdc
    pending_value_usdc
  }
  getEscrowAnalyticsByDay(
    args: {
      p_start_date: "2026-10-01"
      p_end_date: "2026-10-05"
      p_tenant_id: "safetrust"
    }
  ) {
    day
    lifecycle_events
    escrows_funded
    escrows_released
    escrows_disputed
    escrows_resolved
    last_active_users
    escrows_created
    cohort_active_escrows
    cohort_active_value_usdc
  }
}
```

### B. SafeTrust Host Role (`host`)
A tenant-authenticated host user querying their tenant (`safetrust`).

**Headers**:
```http
Content-Type: application/json
x-hasura-admin-secret: <HASURA_ADMIN_SECRET>
x-hasura-role: host
x-hasura-user-id: usr_st_7721
x-hasura-tenant-id: safetrust
```

**Query**:
```graphql
query HostEscrowSummary {
  safetrust_get_escrow_status_summary(args: { tenant_id_input: "safetrust" }) {
    total_escrows
    active_escrows
    completed_escrows
    disputed_escrows
    total_value_usdc
    pending_value_usdc
  }
}
```

> [!NOTE]
> When querying `safetrust_get_escrow_status_summary(args: { tenant_id_input: "hotel_industry" })`, the function filters by the supplied `tenant_id_input`. When deployed behind authenticated API gateways or when session-variable forwarding is enabled, tenant isolation guards the caller to their authorized tenant context.

### C. Anonymous Role (`anonymous`)
Unauthenticated clients must be rejected by Hasura.

**Headers**:
```http
Content-Type: application/json
# (No x-hasura-admin-secret or Authorization header provided)
```

**Query**:
```graphql
query AnonymousAttempt {
  safetrust_get_escrow_status_summary {
    total_escrows
  }
}
```

**Expected Response**:
```json
{
  "errors": [
    {
      "message": "field 'safetrust_get_escrow_status_summary' not found in type: 'query_root'",
      "extensions": {
        "path": "$.selectionSet.safetrust_get_escrow_status_summary",
        "code": "validation-failed"
      }
    }
  ]
}
```

---

## 7. Frontend Polling Semantics (60-Second Default)

The frontend analytics dashboard utilizes polling rather than GraphQL subscriptions for metrics:
- **Default Polling Interval**: `60,000 ms` (60 seconds).
- **Rationale**:
  - `get_escrow_analytics_by_day` executes a `generate_series` date join across multiple tables (`trustless_work_webhook_events`, `trustless_work_escrows`, and `users`).
  - Fund, release and dispute changes are applied by the reconciliation job every 15 minutes, and initialize and milestone approval as their requests complete; polling every 60 seconds captures them without thrashing PostgreSQL execution plans or exhausting connection pools.
  - GraphQL subscriptions on composite SETOF functions place continuous diffing load on Hasura; periodic polling provides a lean, deterministic query pattern.
- **Frontend Hook Example**:
  ```ts
  const { data, loading, error } = useQuery(GET_ANALYTICS_DASHBOARD, {
    variables: { startDate, endDate, tenant: 'safetrust' },
    pollInterval: 60000, // 60-second polling default
    fetchPolicy: 'cache-and-network',
  });
  ```

---

## 8. Running Automated Karate Tests Locally

Execute the automated suite against your local containerized environment:

```bash
# Run entire Karate suite (including analytics)
bin/test

# Inspect test results
open tests/results/karate-summary.html
```

The analytics suite verifies:
1. `tests/karate/features/analytics/analytics-by-day.feature`: Schema types, zero-fill continuity, per-transition counts from reconciliation, multi-asset aggregation, and range boundaries.
2. `tests/karate/features/analytics/escrow-status-summary.feature`: Metric totals, status categorizations, multi-asset amounts, and default arguments.
3. `tests/karate/features/analytics/roles-and-permissions.feature`: Admin versatility, own-tenant visibility, cross-tenant isolation, and anonymous rejection.
4. `tests/karate/features/analytics/escrow-analytics-metric-semantics.feature`: Each metric's definition in [metrics.md](metrics.md).
5. `tests/karate/features/analytics/sync-health.feature`: The sync health summary's fields, admin-only access, and its values for seeded runs and retries.
