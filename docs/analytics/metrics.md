# Analytics metric dictionary

Definitions for every metric returned by the SafeTrust analytics functions. If a
metric's SQL changes, update this file in the same migration PR.

## Conventions

| Topic | Rule |
| --- | --- |
| Time basis | Every daily bucket is a **UTC calendar day**: `[day 00:00Z, day + 1 00:00Z)`. Timestamps are converted with `AT TIME ZONE 'UTC'`, so results don't depend on the server or session time zone. |
| Date range | `getEscrowAnalyticsByDay` takes `p_start_date` and `p_end_date` as GraphQL `date` values. Both ends are inclusive and the range can cover at most 367 days (`p_end_date - p_start_date ≤ 366`). Every day in the range returns a row, with `0` when there is no data. |
| Scope | Rows are filtered by tenant (`p_tenant_id` / `tenant_id_input`), except for user metrics. `safetrust.users` has no `tenant_id` column and is tenant-scoped only by its schema. Session-derived tenant scope replaces the browser argument in ANA-02 (#695). |
| Currency | **Single-asset policy: USDC.** All value metrics sum `amount` only where `asset_code = 'USDC'` and exclude other assets. Values are **nominal** escrow amounts in USDC units. They aren't TVL, revenue, or fees. `asset_issuer` isn't checked. |
| Freshness | Computed live on every query (`STABLE` functions, no cache or materialization). A metric is as fresh as its source table. |

## `getEscrowAnalyticsByDay` — `safetrust.get_escrow_analytics_by_day(date, date, varchar)`

| Metric | Source | Unit | Time basis | Definition | Known limitations |
| --- | --- | --- | --- | --- | --- |
| `day` | generated series | date | UTC day | One row per day in `[p_start_date, p_end_date]`. | — |
| `lifecycle_events` | `trustless_work_webhook_events` | changes | `processed_at` | Escrow status changes applied that day, by any writer: initialize and milestone approval (backend routes) and fund, release, dispute and resolve (reconciliation). Each change is stored as one row, marked processed in the same transaction as the status update. | A rolled-back change leaves no row. Rows that were never processed (an initialize claim that failed part-way, or a duplicate delivery stored before #769) are not changes and aren't counted. Reconciliation applies a change up to 15 minutes after it happened on chain, and it is counted on the day reconciliation applied it. |
| `escrows_funded` | `trustless_work_webhook_events` (`escrow.funded`) | escrows | `processed_at` | Escrows whose funding was applied that day. | Same source and timing as `lifecycle_events`. |
| `escrows_released` | `trustless_work_webhook_events` (`funds.released`) | escrows | `processed_at` | Escrows whose funds were released (status `completed`) that day. | Same source and timing as `lifecycle_events`. |
| `escrows_disputed` | `trustless_work_webhook_events` (`dispute.raised`) | escrows | `processed_at` | Escrows that entered dispute that day. | Same source and timing as `lifecycle_events`. |
| `escrows_resolved` | `trustless_work_webhook_events` (`dispute.resolved`) | escrows | `processed_at` | Escrows whose dispute was resolved that day. | Same source and timing as `lifecycle_events`. |
| `last_active_users` | `users.last_seen` | users | `last_seen` | Users whose **most recent** activity falls on that day. | `last_seen` changes over time. A returning user moves to their newest day and drops out of earlier days, so past buckets shrink over time. This isn't a sign-up or new-user metric, because `users` has no `created_at` column. |
| `escrows_created` | `trustless_work_escrows` | escrows | `created_at` | Escrows created that day. | Changes only if escrow rows are deleted. |
| `cohort_active_escrows` | `trustless_work_escrows` | escrows | `created_at` (cohort) + current `status` | Of the escrows created that day, how many are **currently** `funded`, `active` or `milestone_approved`. | Not a point-in-time count of escrows that were active on that day. Past buckets change as escrows in the cohort complete. A historical count needs a status history table. |
| `cohort_active_value_usdc` | `trustless_work_escrows.amount` | USDC (nominal) | same as `cohort_active_escrows` | Sum of `amount` for the cohort's currently active USDC escrows. | Excludes non-USDC escrows. Same cohort semantics as `cohort_active_escrows`. |

## How a status change becomes one event row

Trustless Work sends no callbacks. Since #769 the backend applies every escrow
status change itself:

| Change | Writer | `event_type` |
| --- | --- | --- |
| Escrow initialized | escrow initialization (`services/escrow.service.ts`) | `escrow.initialized` |
| Milestone approved | milestone approval (`services/milestone.service.ts`) | `milestone.approved` |
| Funded, released, disputed, resolved | reconciliation job, every 15 minutes (`services/reconciliation.service.ts`) | `escrow.funded`, `funds.released`, `dispute.raised`, `dispute.resolved` |

Reconciliation applies each transition with `executeEscrowLifecycleTransition`.
In one transaction it locks the escrow, checks that the transition is allowed,
inserts the event row, updates the escrow and the reservation, and marks the
row processed. The row's `event_identity` is a hash of the tenant, contract,
event type and payload, and the payload includes the observed ledger
sequence. So:

- a rerun of reconciliation for the same ledger state finds the escrow already
  at that status, detects no transition and writes nothing;
- replaying the same transition finds the processed row by its identity and
  writes nothing;
- an escrow already at the target status (another writer got there first)
  writes no row.

The table keeps its historical name, `trustless_work_webhook_events`; renaming
it is left to the Trustless Work V1 schema work (#749).

## `get_escrow_status_summary(varchar)`

These are current-state totals with no time basis.

| Metric | Statuses included | Definition | Notes |
| --- | --- | --- | --- |
| `total_escrows` | all | Every escrow for the tenant. | Counts escrows in every asset. |
| `active_escrows` | `funded`, `active`, `milestone_approved` | Escrows currently holding funds that aren't in dispute. | — |
| `completed_escrows` | `completed` | Escrows released normally. | — |
| `disputed_escrows` | `disputed` | Escrows currently in dispute. | — |
| `total_value_usdc` | every status except `cancelled` | Nominal USDC value of escrows booked through the platform. | `cancelled` escrows never settled, so they're excluded. `resolved` escrows settled through dispute resolution, so they count, the same as `completed`. Before ANA-03, `resolved` was excluded with no stated reason. |
| `pending_value_usdc` | `created`, `pending_funding` | Nominal USDC value of escrows that aren't funded yet. | This amount is included in `total_value_usdc`. |

## Renames from the previous definitions (ANA-03)

Historical: #824 replaced several of these fields again (next section).

| Previous field | Replacement | Why |
| --- | --- | --- |
| `event_count` | `webhook_records`, `lifecycle_events` | It counted raw rows, duplicates included. |
| `processed_count` | `processed_events` | It was bucketed by the row's `created_at`, so old days changed when a retry succeeded. |
| `new_users` | `last_active_users` | It was grouped by the mutable `last_seen`, so it never measured new users. |
| `active_escrows` (daily) | `escrows_created`, `cohort_active_escrows` | It showed a creation cohort's current status, not activity on that day. |
| `escrow_value` | `cohort_active_value_usdc` | It summed amounts in mixed assets. |
| `total_value` / `pending_value` | `total_value_usdc` / `pending_value_usdc` | USDC-only policy, and an explicit status set. |

## Renames for #824 (reconciliation replaces webhooks)

| Previous field | Replacement | Why |
| --- | --- | --- |
| `webhook_records` | removed | It counted webhook deliveries, which stopped after #769. |
| `processed_events` | `lifecycle_events` | Every stored change is processed in the same transaction, so both counted the same rows. |
| `lifecycle_events` (first row per `(contract_id, event_type)`, by `created_at`) | `lifecycle_events` (processed rows, by `processed_at`) | Rows are unique per change now. Deduplicating on `(contract_id, event_type)` would hide a legitimate repeat. |
| — | `escrows_funded`, `escrows_released`, `escrows_disputed`, `escrows_resolved` | Per-transition counts. |
| `get_webhook_health_summary` | `get_sync_health_summary` | Health is measured on reconciliation runs and confirmation retries. |

## `get_sync_health_summary(json)`

Admin-only operational health: Hasura exposes the return view to `admin` only.
Non-admin callers of the SQL function are scoped to their verified
`x-hasura-tenant-id`. Admin sees every tenant, and the row reports the worst
case across tenants.

| Metric | Source | Definition |
| --- | --- | --- |
| `last_run_at` | `reconciliation_runs.finished_at` | When the most recent reconciliation run finished. `NULL` before the first run. |
| `last_run_status` | `reconciliation_runs.status` | `succeeded`, `partial` (finished, but some escrows weren't confirmed or an error was recorded) or `failed` (the run stopped). Across tenants: the worst of each tenant's latest run. |
| `last_success_at` | `reconciliation_runs` | When the last `succeeded` run finished. Across tenants: the oldest of each tenant's last success. `NULL` while any tenant has no successful run. |
| `sync_lag_seconds` | `last_success_at` | Seconds since `last_success_at`. More than about 900 (one 15-minute cycle) means a run was missed or didn't fully succeed. `NULL` when `last_success_at` is. |
| `escrows_not_synced` | `reconciliation_runs.escrows_not_synced` | Escrows the latest run couldn't confirm: not returned by the indexer, in a failed chunk, skipped as invalid, or withheld after a failed transition. Summed over each tenant's latest run. |
| `pending_retries` | `escrow_confirmation_retries` | Confirmation retries still `retrying`. |
| `dead_letter_retries` | `escrow_confirmation_retries` | Confirmation retries that used up their attempts (`dead_letter`). |
| `oldest_pending_retry_age_minutes` | `escrow_confirmation_retries.created_at` | Age of the oldest retry still `retrying`. `NULL` when there is none. |

The sync handler (`routes/reconciliation/sync-escrows.handler.ts`) writes one
`reconciliation_runs` row per tenant per run. If that write fails, it is logged
and the sync still succeeds.

## Dashboard labels

The dashboard (`dApp-SafeTrust`, `apps/frontend/src/hooks/use-analytics-data.ts`) should show these labels instead of "Page Views" and "Interactions":

| Field | Label |
| --- | --- |
| `lifecycle_events` | Escrow status changes |
| `escrows_funded` | Escrows funded |
| `escrows_released` | Escrows released |
| `escrows_disputed` | Escrows disputed |
| `escrows_resolved` | Disputes resolved |
| `last_active_users` | Users last active |
| `escrows_created` | Escrows created |
| `cohort_active_value_usdc` | Nominal value still active (USDC) |

`webhook_records` and `processed_events` no longer exist. The dApp must stop
requesting them in the same release as this migration, or its whole query
fails.

"Avg Actions/User" has no valid equivalent. `last_active_users` isn't a per-day active-user denominator, so remove this card instead of relabeling it.
