/**
 * Database-level checks that reconciliation records each applied transition
 * as exactly one event row, and that the analytics and sync-health functions
 * read them (#824).
 *
 * Opt-in: needs a PostgreSQL database with the safetrust migrations applied,
 * reached through the usual POSTGRES_* variables.
 *
 *   RECONCILIATION_DB_TEST=true POSTGRES_HOST=localhost POSTGRES_PORT=5434 \
 *   POSTGRES_PASSWORD=... npx jest reconciliation-events.integration
 */
import db, { pool } from '../../db/pool'
import { insertReconciliationRun } from '../reconciliation.repository'
import {
  applyReconciliationTransitions,
  detectReconciliationTransitions,
  summarizeReconciliationRun,
} from '../../services/reconciliation.service'

const describeDb = process.env.RECONCILIATION_DB_TEST === 'true' ? describe : describe.skip

// A tenant of its own, so seeded or concurrent data never changes the counts.
const TENANT = 'test-recon-events'
const CONTRACT = 'CTESTRECONEVENTS_DISPUTE'

async function eventRows() {
  const { rows } = await db.query<{ event_type: string; processed: boolean }>(
    `SELECT event_type, processed
       FROM safetrust.trustless_work_webhook_events
      WHERE tenant_id = $1 AND contract_id = $2`,
    [TENANT, CONTRACT]
  )
  return rows
}

async function cleanup() {
  await db.query(`DELETE FROM safetrust.trustless_work_webhook_events WHERE tenant_id = $1`, [TENANT])
  await db.query(`DELETE FROM safetrust.trustless_work_escrows WHERE tenant_id = $1`, [TENANT])
  await db.query(`DELETE FROM safetrust.reconciliation_runs WHERE tenant_id = $1`, [TENANT])
}

describeDb('reconciliation transition events (database)', () => {
  const notify = jest.fn().mockResolvedValue(undefined)

  beforeEach(async () => {
    await cleanup()
    await db.query(
      `INSERT INTO safetrust.trustless_work_escrows
         (contract_id, marker, approver, releaser, escrow_type, status, amount, balance, asset_code, tenant_id)
       VALUES ($1, 'GHOST', 'GGUEST', 'GPLATFORM', 'single_release', 'funded', 100, 100, 'USDC', $2)`,
      [CONTRACT, TENANT]
    )
  })

  afterAll(async () => {
    await cleanup()
    await pool.end()
  })

  // A dispute is not a money-moving transition, so no on-chain verification runs.
  const observed = [
    { contractId: CONTRACT, status: 'disputed', amount: 100, balance: 100, ledgerSeq: '50' },
  ]

  async function reconcileOnce() {
    const { rows: local } = await db.query<{ contract_id: string; status: string }>(
      `SELECT contract_id, status FROM safetrust.trustless_work_escrows
        WHERE tenant_id = $1 AND contract_id = $2`,
      [TENANT, CONTRACT]
    )
    const transitions = detectReconciliationTransitions(local, observed)
    return applyReconciliationTransitions(transitions, { tenantId: TENANT, notify })
  }

  it('writes one processed event per applied transition, in the same transaction', async () => {
    const summary = await reconcileOnce()

    expect(summary).toEqual(expect.objectContaining({ detected: 1, applied: 1, failed: 0 }))
    expect(await eventRows()).toEqual([{ event_type: 'dispute.raised', processed: true }])
    const { rows } = await db.query<{ status: string; ledger_seq: string }>(
      `SELECT status, ledger_seq::text FROM safetrust.trustless_work_escrows WHERE contract_id = $1`,
      [CONTRACT]
    )
    expect(rows[0]).toEqual({ status: 'disputed', ledger_seq: '50' })
  })

  it('writes no event when reconciliation runs again for the same ledger state', async () => {
    await reconcileOnce()
    const second = await reconcileOnce()

    expect(second.detected).toBe(0)
    expect(await eventRows()).toHaveLength(1)
  })

  it('writes no event when the same transition is replayed for the same ledger', async () => {
    const transition = detectReconciliationTransitions(
      [{ contract_id: CONTRACT, status: 'funded' }],
      observed
    )
    await applyReconciliationTransitions(transition, { tenantId: TENANT, notify })
    const replay = await applyReconciliationTransitions(transition, { tenantId: TENANT, notify })

    expect(replay).toEqual(expect.objectContaining({ applied: 0, duplicates: 1 }))
    expect(await eventRows()).toHaveLength(1)
  })

  it('counts the transition in get_escrow_analytics_by_day', async () => {
    await reconcileOnce()

    const { rows } = await db.query(
      `SELECT lifecycle_events::int, escrows_funded::int, escrows_released::int,
              escrows_disputed::int, escrows_resolved::int
         FROM safetrust.get_escrow_analytics_by_day(
           (NOW() AT TIME ZONE 'UTC')::date, (NOW() AT TIME ZONE 'UTC')::date, $1)`,
      [TENANT]
    )
    expect(rows).toEqual([
      {
        lifecycle_events: 1,
        escrows_funded: 0,
        escrows_released: 0,
        escrows_disputed: 1,
        escrows_resolved: 0,
      },
    ])
  })

  it('reports the recorded run in get_sync_health_summary', async () => {
    const startedAt = new Date(Date.now() - 60_000)
    await insertReconciliationRun(
      summarizeReconciliationRun(
        TENANT,
        startedAt,
        {
          sync: {
            totalEscrows: 1,
            chunks: 1,
            updated: 1,
            unchanged: 0,
            skipped: 0,
            errors: [],
          },
        },
        new Date(Date.now() - 30_000)
      )
    )

    const session = JSON.stringify({ 'x-hasura-role': 'host', 'x-hasura-tenant-id': TENANT })
    const { rows } = await db.query<{
      last_run_status: string
      sync_lag_seconds: string
      escrows_not_synced: string
    }>(
      `SELECT last_run_status, sync_lag_seconds::text, escrows_not_synced::text
         FROM safetrust.get_sync_health_summary($1::json)`,
      [session]
    )

    expect(rows).toHaveLength(1)
    expect(rows[0].last_run_status).toBe('succeeded')
    expect(rows[0].escrows_not_synced).toBe('0')
    expect(Number(rows[0].sync_lag_seconds)).toBeGreaterThanOrEqual(29)
  })
})
