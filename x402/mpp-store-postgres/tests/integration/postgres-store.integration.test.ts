/**
 * Integration coverage for the acceptance criteria that need a real database:
 *
 *   - 20 parallel requests with the same credential → exactly one succeeds
 *   - a credential used before a restart is rejected after it
 *   - two instances sharing one database reject each other's used credentials
 *
 * These require PostgreSQL with the `1796700000000_mpp_postgres_store`
 * migration applied. Run them with:
 *
 *   MPP_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5434/postgres \
 *     npm run test:integration
 *
 * Without the variable the suite is skipped, so `npm test` works on a bare
 * checkout.
 */

import { Pool } from 'pg';

import { createPostgresStore } from '../../src/store';
import { recordSettlement, recoverOnChainCharge } from '../../src/settlements';

const DATABASE_URL = process.env.MPP_TEST_DATABASE_URL;
const describeWithDb = DATABASE_URL ? describe : describe.skip;

jest.setTimeout(30_000);

describeWithDb('PostgreSQL MPP store (integration)', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 25 });
    // Fail loudly if the migration has not been applied.
    await pool.query('SELECT 1 FROM safetrust.mpp_store LIMIT 1');
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE safetrust.mpp_store');
    await pool.query('TRUNCATE safetrust.mpp_settlements');
  });

  afterAll(async () => {
    await pool.end();
  });

  it('lets exactly one of 20 concurrent requests spend the same credential', async () => {
    const store = createPostgresStore({ db: pool, pool });
    const credential = 'stellar:testnet:credential-concurrent';

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        store.update(credential, (current) =>
          current === null
            ? { op: 'set' as const, value: { spentAt: 'now' }, result: 'won' }
            : { op: 'noop' as const, result: 'lost' },
        ),
      ),
    );

    expect(results.filter((result) => result === 'won')).toHaveLength(1);
    expect(results.filter((result) => result === 'lost')).toHaveLength(19);
  });

  it('rejects a credential that was used before a restart', async () => {
    const beforeRestart = createPostgresStore({ db: pool, pool });
    await beforeRestart.update('credential-restart', () => ({
      op: 'set',
      value: { spent: true },
      result: null,
    }));

    // A new process would build a new store (and a new pool) against the same DB.
    const restartedPool = new Pool({ connectionString: DATABASE_URL, max: 5 });
    const afterRestart = createPostgresStore({
      db: restartedPool,
      pool: restartedPool,
    });

    const outcome = await afterRestart.update('credential-restart', (current) =>
      current === null
        ? { op: 'set' as const, value: { spent: true }, result: 'accepted' }
        : { op: 'noop' as const, result: 'rejected' },
    );

    expect(outcome).toBe('rejected');
    await restartedPool.end();
  });

  it('shares replay state between two instances', async () => {
    const instanceA = createPostgresStore({ db: pool, pool });
    const instanceB = createPostgresStore({ db: pool, pool });

    await instanceA.update('shared-credential', () => ({
      op: 'set',
      value: { spent: true },
      result: null,
    }));

    await expect(instanceB.get('shared-credential')).resolves.toEqual({
      spent: true,
    });

    const outcome = await instanceB.update('shared-credential', (current) =>
      current === null
        ? { op: 'set' as const, value: {}, result: 'accepted' }
        : { op: 'noop' as const, result: 'rejected' },
    );
    expect(outcome).toBe('rejected');
  });

  it('stores amounts as NUMERIC without floating-point drift', async () => {
    const receipt = {
      service: 'webhook:escrow-status',
      amount: '0.1234567',
      network: 'testnet' as const,
      payerAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      txHash: 'numeric-hash',
    };

    await recordSettlement(pool, receipt);

    const { rows } = await pool.query<{ amount: string; data_type: string }>(
      `SELECT s.amount::text AS amount, c.data_type
         FROM safetrust.mpp_settlements s
         JOIN information_schema.columns c
           ON c.table_schema = 'safetrust'
          AND c.table_name = 'mpp_settlements'
          AND c.column_name = 'amount'
        WHERE s.tx_hash = $1`,
      ['numeric-hash'],
    );

    expect(rows[0]?.amount).toBe('0.1234567');
    expect(rows[0]?.data_type).toBe('numeric');
  });

  it('records a payment once even when it is recovered twice', async () => {
    const receipt = {
      service: 'webhook:escrow-status',
      amount: '0.0050000',
      network: 'testnet' as const,
      payerAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      txHash: 'recovered-hash',
    };

    const first = await recoverOnChainCharge(pool, receipt);
    const second = await recoverOnChainCharge(pool, receipt);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.id).toBe(first.id);

    const { rows } = await pool.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM safetrust.mpp_settlements',
    );
    expect(rows[0]?.count).toBe('1');
  });

  it('keeps the MPP tables out of reach for the Hasura role', async () => {
    const { rows } = await pool.query<{ can_select: boolean }>(
      `SELECT has_table_privilege('hasura', 'safetrust.mpp_store', 'SELECT') AS can_select`,
    );

    expect(rows[0]?.can_select).toBe(false);
  });
});
