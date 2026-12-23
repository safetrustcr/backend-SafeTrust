import {
  findSettlementByTxHash,
  listUnconfirmedSettlements,
  markSettlement,
  recordSettlement,
  recoverOnChainCharge,
} from '../src/settlements';

type Row = Record<string, unknown>;

class RecordingDb {
  public readonly queries: Array<{ text: string; values?: unknown[] }> = [];

  constructor(private readonly respond: (sql: string, values?: unknown[]) => Row[] = () => []) {}

  async query(text: string, values?: unknown[]) {
    const sql = text.replace(/\s+/g, ' ').trim();
    this.queries.push({ text: sql, values });
    const rows = this.respond(sql, values);
    return { rows, rowCount: rows.length };
  }
}

const baseReceipt = {
  service: 'webhook:escrow-status',
  amount: '0.0050000',
  network: 'testnet' as const,
  payerAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
  txHash: 'abc123',
};

describe('recordSettlement', () => {
  it('inserts the receipt and reports it as newly created', async () => {
    const db = new RecordingDb(() => [{ id: 'row-1' }]);

    const result = await recordSettlement(db as never, baseReceipt);

    expect(result).toEqual({ id: 'row-1', txHash: 'abc123', created: true });

    const [query] = db.queries;
    expect(query.text).toContain('ON CONFLICT (tx_hash) DO NOTHING');
    expect(query.text).toContain('$3::numeric');
    expect(query.values?.[2]).toBe('0.0050000');
    // Amount is bound as a decimal string, never a JS number.
    expect(typeof query.values?.[2]).toBe('string');
  });

  it('defaults intent to charge and status to recorded', async () => {
    const db = new RecordingDb(() => [{ id: 'row-1' }]);

    await recordSettlement(db as never, baseReceipt);

    const [query] = db.queries;
    expect(query.values?.[0]).toBe('charge');
    expect(query.values?.[7]).toBe('recorded');
  });

  it('is idempotent: an already-recorded payment returns the existing row', async () => {
    let call = 0;
    const db = new RecordingDb((sql) => {
      if (sql.startsWith('INSERT INTO')) {
        call += 1;
        return []; // conflict — nothing inserted
      }
      return [{ id: 'row-1', tx_hash: 'abc123', status: 'recorded' }];
    });

    const result = await recordSettlement(db as never, baseReceipt);

    expect(result).toEqual({ id: 'row-1', txHash: 'abc123', created: false });
    expect(call).toBe(1);
    expect(db.queries[1].text).toContain('SELECT id, tx_hash, status');
  });

  it('throws instead of silently succeeding when the conflicting row is gone', async () => {
    const db = new RecordingDb(() => []);

    await expect(recordSettlement(db as never, baseReceipt)).rejects.toThrow(
      /vanished after conflict/,
    );
  });

  it('records a recovered charge with the recovered status', async () => {
    const db = new RecordingDb(() => [{ id: 'row-9' }]);

    await recoverOnChainCharge(db as never, baseReceipt);

    expect(db.queries[0].values?.[7]).toBe('recovered');
  });
});

describe('findSettlementByTxHash', () => {
  it('returns null when there is no receipt', async () => {
    const db = new RecordingDb(() => []);

    await expect(findSettlementByTxHash(db as never, 'nope')).resolves.toBeNull();
  });

  it('maps the row', async () => {
    const db = new RecordingDb(() => [
      { id: 'row-1', tx_hash: 'abc123', status: 'confirmed' },
    ]);

    await expect(findSettlementByTxHash(db as never, 'abc123')).resolves.toEqual({
      id: 'row-1',
      txHash: 'abc123',
      status: 'confirmed',
    });
  });
});

describe('markSettlement', () => {
  it('stamps confirmed_at only when moving to confirmed', async () => {
    const db = new RecordingDb();

    await markSettlement(db as never, 'abc123', 'confirmed');

    const [query] = db.queries;
    expect(query.text).toContain('confirmed_at = CASE WHEN $2 = ');
    expect(query.values).toEqual(['abc123', 'confirmed']);
  });
});

describe('listUnconfirmedSettlements', () => {
  it('maps rows and preserves the decimal string amount', async () => {
    const recordedAt = new Date('2026-12-01T00:00:00Z');
    const db = new RecordingDb(() => [
      {
        id: 'row-1',
        tx_hash: 'abc123',
        amount: '0.0050000',
        network: 'testnet',
        payer_address: 'GABC',
        status: 'recorded',
        recorded_at: recordedAt,
      },
    ]);

    const [settlement] = await listUnconfirmedSettlements(
      db as never,
      new Date('2026-12-02T00:00:00Z'),
    );

    expect(settlement).toEqual({
      id: 'row-1',
      txHash: 'abc123',
      amount: '0.0050000',
      network: 'testnet',
      payerAddress: 'GABC',
      status: 'recorded',
      recordedAt,
    });
  });

  it('clamps the limit so a caller cannot ask for an unbounded scan', async () => {
    const db = new RecordingDb();

    await listUnconfirmedSettlements(db as never, new Date(), 10_000);

    expect(db.queries[0].values?.[1]).toBe(1000);
  });
});
