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
    expect(query.text).toContain('expires_at <= $1');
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
