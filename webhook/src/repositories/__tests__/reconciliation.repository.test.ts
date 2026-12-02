jest.mock('../../services/db', () => ({ query: jest.fn() }))

import { findStaleEscrows, upsertEscrows, fetchTenantIds } from '../reconciliation.repository'
import { getPlatformTenantId } from '../../config/tenant'

const db = require('../../services/db')

describe('reconciliation repository', () => {
  beforeEach(() => {
    db.query.mockReset()
  })

  it('persists an escrow and reports an updated row', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await expect(upsertEscrows([{ contractId: 'C1' }])).resolves.toEqual({
      updated: 1,
      unchanged: 0,
      skipped: 0,
    })
    expect(db.query).toHaveBeenCalledTimes(1)
    expect(db.query.mock.calls[0][1][9]).toBe(getPlatformTenantId())
  })

  it('emits balanced SQL for unversioned upserts', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await upsertEscrows([{ contractId: 'C1' }])

    const sql = db.query.mock.calls[0][0]
    const sqlWithoutCommentsOrStrings = sql
      .replace(/--.*$/gm, '')
      .replace(/'(?:[^']|'')*'/g, "''")
    let parenthesisDepth = 0

    for (const character of sqlWithoutCommentsOrStrings) {
      if (character === '(') parenthesisDepth++
      if (character === ')') parenthesisDepth--
      expect(parenthesisDepth).toBeGreaterThanOrEqual(0)
    }

    expect(parenthesisDepth).toBe(0)
  })

  it('passes the supplied tenant to the unversioned upsert', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await upsertEscrows([{ contractId: 'C1' }], 'tenant-custom')

    expect(db.query.mock.calls[0][1]).toEqual([
      'C1',
      'created',
      0,
      0,
      '',
      '',
      '',
      'single_release',
      null,
      'tenant-custom',
    ])
  })

  it('allows a versioned upsert at the same ledger when status and balance match the lifecycle commit', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await expect(
      upsertEscrows([
        {
          contractId: 'C1',
          status: 'funded',
          amount: 100,
          balance: 100,
          ledgerSeq: '30',
        },
      ], 'tenant-custom')
    ).resolves.toEqual({ updated: 1, unchanged: 0, skipped: 0 })

    const [sql, params] = db.query.mock.calls[0]
    expect(sql).toContain(
      'WHERE (\n    safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id'
    )
    expect(sql).toContain('EXCLUDED.ledger_seq > safetrust.trustless_work_escrows.ledger_seq')
    expect(sql).toContain(
      'EXCLUDED.ledger_seq = safetrust.trustless_work_escrows.ledger_seq'
    )
    expect(sql).toContain(
      'safetrust.trustless_work_escrows.status = EXCLUDED.status'
    )
    expect(sql).toContain(
      'safetrust.trustless_work_escrows.balance = EXCLUDED.balance'
    )
    expect(params).toContain('30')
    expect(params[10]).toBe('tenant-custom')
  })

  it('scopes stale escrow lookup to the supplied tenant', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'stale-1' }] })

    await expect(findStaleEscrows(5, 'tenant-custom')).resolves.toEqual(['stale-1'])

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE tenant_id = $2'),
      [5, 'tenant-custom']
    )
  })

  it('lists distinct tenant ids that own escrow rows', async () => {
    db.query.mockResolvedValueOnce({
      rows: [{ tenant_id: 'hotel_industry' }, { tenant_id: 'safetrust' }],
    })

    await expect(fetchTenantIds()).resolves.toEqual([
      'hotel_industry',
      'safetrust',
    ])

    const [sql] = db.query.mock.calls[0]
    expect(sql).toContain('SELECT DISTINCT tenant_id')
    expect(sql).toContain('FROM safetrust.trustless_work_escrows')
  })


  it('finds stale escrows for a non-default tenant', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'hotel_1' }] })

    await expect(findStaleEscrows(7, 'hotel_industry')).resolves.toEqual([
      'hotel_1',
    ])

    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE tenant_id = $2'),
      [7, 'hotel_industry']
    )
  })

  it('passes a non-default tenant as the last upsert param', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await expect(
      upsertEscrows([{ contractId: 'C1' }], 'hotel_industry')
    ).resolves.toEqual({ updated: 1, unchanged: 0, skipped: 0 })

    const [, params] = db.query.mock.calls[0]
    expect(params[params.length - 1]).toBe('hotel_industry')
  })

  it('only updates an unversioned row owned by the syncing tenant', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await expect(
      upsertEscrows([{ contractId: 'C1' }], 'hotel_industry')
    ).resolves.toEqual({ updated: 1, unchanged: 0, skipped: 0 })

    const [sql] = db.query.mock.calls[0]
    expect(sql).toContain(
      'safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id'
    )
  })

  it('only updates a versioned row owned by the syncing tenant', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ contract_id: 'C1' }] })

    await expect(
      upsertEscrows(
        [{ contractId: 'C1', status: 'funded', ledgerSeq: '30' }],
        'hotel_industry'
      )
    ).resolves.toEqual({ updated: 1, unchanged: 0, skipped: 0 })

    const [sql] = db.query.mock.calls[0]
    expect(sql).toContain(
      'safetrust.trustless_work_escrows.tenant_id = EXCLUDED.tenant_id'
    )
  })
})
