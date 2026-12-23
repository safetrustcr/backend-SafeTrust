import { pruneExpiredStoreEntries } from '../src/retention';

class RecordingDb {
  public readonly queries: Array<{ text: string; values?: unknown[] }> = [];
  public rowCount: number | null = 0;

  async query(text: string, values?: unknown[]) {
    this.queries.push({ text: text.replace(/\s+/g, ' ').trim(), values });
    return { rows: [], rowCount: this.rowCount };
  }
}

describe('pruneExpiredStoreEntries', () => {
  it('only deletes rows that carry an expiry', async () => {
    const db = new RecordingDb();

    await pruneExpiredStoreEntries(db as never);

    const [query] = db.queries;
    // Permanent replay markers (expires_at IS NULL) must never be selected.
    expect(query.text).toContain('expires_at IS NOT NULL');
    expect(query.text).toContain('expires_at <= LEAST($1::timestamptz, NOW())');
  });

  it('uses the database clock when no cutoff is given', async () => {
    const db = new RecordingDb();

    await pruneExpiredStoreEntries(db as never);

    // No application-side timestamp: LEAST(NULL, NOW()) resolves to NOW().
    expect(db.queries[0].values?.[0]).toBeNull();
    expect(db.queries[0].text).toContain('NOW()');
  });

  it('caps an explicit cutoff at the database clock', async () => {
    const db = new RecordingDb();
    const before = new Date('2030-01-01T00:00:00Z');

    await pruneExpiredStoreEntries(db as never, { before });

    // A future cutoff from a host clock running ahead cannot widen the window.
    expect(db.queries[0].text).toContain('LEAST($1::timestamptz, NOW())');
    expect(db.queries[0].values?.[0]).toBe(before);
  });

  it('prunes a store table created with a custom schema and table', async () => {
    const db = new RecordingDb();

    await pruneExpiredStoreEntries(db as never, {
      schema: 'billing',
      table: 'mpp_store_shadow',
    });

    expect(db.queries[0].text).toContain('billing.mpp_store_shadow');
    expect(db.queries[0].text).not.toContain('safetrust.mpp_store');
  });

  it('rejects identifiers that are not plain SQL names', async () => {
    const db = new RecordingDb();

    await expect(
      pruneExpiredStoreEntries(db as never, { table: 'mpp_store; DROP TABLE x' }),
    ).rejects.toThrow(/invalid schema\/table identifier/);
    expect(db.queries).toHaveLength(0);
  });

  it('batches the delete so a large backlog does not lock the table', async () => {
    const db = new RecordingDb();

    await pruneExpiredStoreEntries(db as never, { batchSize: 250 });

    expect(db.queries[0].values?.[1]).toBe(250);
  });

  it('clamps an oversized batch', async () => {
    const db = new RecordingDb();

    await pruneExpiredStoreEntries(db as never, { batchSize: 1_000_000 });

    expect(db.queries[0].values?.[1]).toBe(10_000);
  });

  it('returns the number of deleted rows', async () => {
    const db = new RecordingDb();
    db.rowCount = 7;

    await expect(pruneExpiredStoreEntries(db as never)).resolves.toBe(7);
  });

  it('treats a null rowCount as zero deletions', async () => {
    const db = new RecordingDb();
    db.rowCount = null;

    await expect(pruneExpiredStoreEntries(db as never)).resolves.toBe(0);
  });
});
