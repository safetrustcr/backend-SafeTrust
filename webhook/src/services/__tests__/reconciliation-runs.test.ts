import { insertReconciliationRun } from '../../repositories/reconciliation.repository'
import {
  recordReconciliationRun,
  summarizeReconciliationRun,
  type SyncSummary,
} from '../reconciliation.service'

jest.mock('../../repositories/reconciliation.repository', () => ({
  ...jest.requireActual('../../repositories/reconciliation.repository'),
  insertReconciliationRun: jest.fn(),
}))

const insertMock = insertReconciliationRun as jest.Mock

const startedAt = new Date('2026-12-01T10:00:00Z')
const finishedAt = new Date('2026-12-01T10:00:05Z')

function sync(overrides: Partial<SyncSummary> = {}): SyncSummary {
  return {
    totalEscrows: 4,
    chunks: 1,
    updated: 1,
    unchanged: 3,
    skipped: 0,
    errors: [],
    transitions: {
      detected: 1,
      applied: 1,
      duplicates: 0,
      failed: 0,
      errors: [],
      failedContractIds: [],
    },
    ...overrides,
  }
}

describe('summarizeReconciliationRun', () => {
  it('marks a run that confirmed every escrow as succeeded', () => {
    expect(summarizeReconciliationRun('safetrust', startedAt, { sync: sync() }, finishedAt)).toEqual({
      tenantId: 'safetrust',
      startedAt,
      finishedAt,
      status: 'succeeded',
      escrowsChecked: 4,
      escrowsNotSynced: 0,
      transitionsApplied: 1,
      errorCount: 0,
    })
  })

  it('counts escrows neither written nor confirmed as not synced, and marks the run partial', () => {
    // 4 escrows: 1 written, 1 unchanged, 1 withheld after a failed transition,
    // 1 not returned by the indexer.
    const run = summarizeReconciliationRun(
      'safetrust',
      startedAt,
      {
        sync: sync({
          updated: 1,
          unchanged: 1,
          skipped: 1,
          transitions: {
            detected: 2,
            applied: 1,
            duplicates: 0,
            failed: 1,
            errors: ['C-BAD: state conflict'],
            failedContractIds: ['C-BAD'],
          },
        }),
      },
      finishedAt
    )

    expect(run).toEqual(
      expect.objectContaining({ status: 'partial', escrowsNotSynced: 2, errorCount: 1 })
    )
  })

  it('marks a run with a failed chunk as partial', () => {
    const run = summarizeReconciliationRun(
      'safetrust',
      startedAt,
      { sync: sync({ updated: 0, unchanged: 0, errors: ['chunk_0: indexer timeout'] }) },
      finishedAt
    )

    expect(run).toEqual(
      expect.objectContaining({ status: 'partial', escrowsNotSynced: 4, errorCount: 1 })
    )
  })

  it('marks a run that threw as failed', () => {
    expect(
      summarizeReconciliationRun('safetrust', startedAt, { error: new Error('down') }, finishedAt)
    ).toEqual(
      expect.objectContaining({
        status: 'failed',
        escrowsChecked: 0,
        escrowsNotSynced: 0,
        transitionsApplied: 0,
        errorCount: 1,
      })
    )
  })
})

describe('recordReconciliationRun', () => {
  beforeEach(() => insertMock.mockReset())

  it('stores the run', async () => {
    const run = summarizeReconciliationRun('safetrust', startedAt, { sync: sync() }, finishedAt)
    insertMock.mockResolvedValueOnce(undefined)

    await recordReconciliationRun(run)

    expect(insertMock).toHaveBeenCalledWith(run)
  })

  it('does not fail the sync when the run cannot be stored', async () => {
    insertMock.mockRejectedValueOnce(new Error('insert failed'))

    await expect(
      recordReconciliationRun(
        summarizeReconciliationRun('safetrust', startedAt, { sync: sync() }, finishedAt)
      )
    ).resolves.toBeUndefined()
  })
})
