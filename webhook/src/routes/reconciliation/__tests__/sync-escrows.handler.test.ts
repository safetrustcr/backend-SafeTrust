import { runHandler } from '../../__tests__/run-handler'
'use strict'

import { Request, Response } from 'express'
import * as reconciliationService from '../../../services/reconciliation.service'

jest.mock('../../../services/reconciliation.service', () => ({
  ...jest.requireActual('../../../services/reconciliation.service'),
  fetchEscrowContractIds: jest.fn(),
  syncEscrowsWithIndexer: jest.fn(),
  detectStaleEscrows: jest.fn(),
  listReconciliationTenants: jest.fn(),
  recordReconciliationRun: jest.fn(),
}))

describe('syncEscrowsHandler', () => {
  let syncEscrowsHandler: (req: Request, res: Response) => Promise<Response>
  const originalPlatformTenantId = process.env.PLATFORM_TENANT_ID

  beforeEach(async () => {
    jest.clearAllMocks()
    process.env.PLATFORM_TENANT_ID = 'tenant-test'
    ;(reconciliationService.fetchEscrowContractIds as jest.Mock).mockResolvedValue([])
    ;(reconciliationService.syncEscrowsWithIndexer as jest.Mock).mockResolvedValue({
      totalEscrows: 0,
      chunks: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      errors: [],
    })
    ;(reconciliationService.detectStaleEscrows as jest.Mock).mockResolvedValue([])
    ;(reconciliationService.listReconciliationTenants as jest.Mock).mockResolvedValue(['tenant-test'])
    ;(reconciliationService.recordReconciliationRun as jest.Mock).mockResolvedValue(undefined)
    const module = await import('../sync-escrows.handler')
    syncEscrowsHandler = module.syncEscrowsHandler
  })

  afterEach(() => {
    if (originalPlatformTenantId === undefined) {
      delete process.env.PLATFORM_TENANT_ID
    } else {
      process.env.PLATFORM_TENANT_ID = originalPlatformTenantId
    }
  })

  it('returns 200 with zero counts when no escrows are found', async () => {
    const req = {} as Request
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await runHandler(syncEscrowsHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      {
        success: true,
        data: expect.objectContaining({
          totalEscrows: 0,
        }),
      }
    )
    const { data } = (res.json as jest.Mock).mock.calls[0][0]
    expect(Object.keys(data).filter((key) => key.startsWith('soroban'))).toEqual([])
  })

  it('processes chunks successfully', async () => {
    ;(reconciliationService.fetchEscrowContractIds as jest.Mock).mockResolvedValueOnce([
      'mock_1',
    ])
    ;(reconciliationService.syncEscrowsWithIndexer as jest.Mock).mockResolvedValueOnce({
      totalEscrows: 1,
      chunks: 1,
      updated: 1,
      unchanged: 0,
      skipped: 0,
      errors: [],
      transitions: {
        detected: 1,
        applied: 0,
        duplicates: 0,
        failed: 1,
        errors: ['mock_1: mirror unavailable'],
        failedContractIds: ['mock_1'],
      },
    })

    const req = {} as Request
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await runHandler(syncEscrowsHandler, req, res)

    expect(reconciliationService.fetchEscrowContractIds).toHaveBeenCalledWith('tenant-test')
    expect(reconciliationService.syncEscrowsWithIndexer).toHaveBeenCalledWith(['mock_1'], {
      applyTransitions: true,
      tenantId: 'tenant-test',
    })
    expect(reconciliationService.detectStaleEscrows).toHaveBeenCalledWith(7, 'tenant-test')

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      {
        success: true,
        data: expect.objectContaining({
          totalEscrows: 1,
          updated: 1,
        }),
      }
    )
  })

  it('handles fatal database error with 500 status', async () => {
  // Tenant discovery failure is fatal (500): a per-tenant failure is
  // recorded in the summary instead, so the rejection must come from
  // listReconciliationTenants, not from a single tenant sync.
  ;(reconciliationService.listReconciliationTenants as jest.Mock).mockRejectedValueOnce(
      new Error('DB connection failed')
    )

    const req = {} as Request
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await runHandler(syncEscrowsHandler, req, res)

    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'Internal server error' }))
  })
  it('syncs escrows for every tenant, including a non-default tenant', async () => {
    ;(reconciliationService.listReconciliationTenants as jest.Mock).mockResolvedValue([
      'safetrust',
      'hotel_industry',
    ])
    ;(reconciliationService.fetchEscrowContractIds as jest.Mock).mockImplementation(
      async (tenantId: string) =>
        tenantId === 'hotel_industry' ? ['hotel_1'] : ['mock_1']
    )
    ;(reconciliationService.syncEscrowsWithIndexer as jest.Mock)
      .mockResolvedValueOnce({
        totalEscrows: 1,
        chunks: 1,
        updated: 1,
        unchanged: 0,
        skipped: 0,
        errors: [],
      })
      .mockResolvedValueOnce({
        totalEscrows: 1,
        chunks: 1,
        updated: 1,
        unchanged: 0,
        skipped: 0,
        errors: [],
      })

    const req = {} as Request
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await syncEscrowsHandler(req, res)

    expect(reconciliationService.fetchEscrowContractIds).toHaveBeenCalledWith(
      'hotel_industry'
    )
    expect(reconciliationService.syncEscrowsWithIndexer).toHaveBeenCalledWith(
      ['hotel_1'],
      {
        applyTransitions: true,
        tenantId: 'hotel_industry',
      }
    )
    expect(reconciliationService.detectStaleEscrows).toHaveBeenCalledWith(
      7,
      'hotel_industry'
    )
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      {
        success: true,
        data: expect.objectContaining({
          totalEscrows: 2,
          updated: 2,
        }),
      }
    )
  })

  it('records a per-tenant failure and still syncs the next tenant', async () => {
    ;(reconciliationService.listReconciliationTenants as jest.Mock).mockResolvedValue([
      'safetrust',
      'hotel_industry',
    ])
    ;(reconciliationService.syncEscrowsWithIndexer as jest.Mock)
      .mockRejectedValueOnce(new Error('indexer unavailable'))
      .mockResolvedValueOnce({
        totalEscrows: 1,
        chunks: 1,
        updated: 1,
        unchanged: 0,
        skipped: 0,
        errors: [],
      })

    const req = {} as Request
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await syncEscrowsHandler(req, res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(
      {
        success: true,
        data: expect.objectContaining({
          totalEscrows: 1,
          updated: 1,
          errors: 1,
        }),
      }
    )

    const runs = (reconciliationService.recordReconciliationRun as jest.Mock).mock.calls.map(
      ([run]) => run
    )
    expect(runs).toEqual([
      expect.objectContaining({ tenantId: 'safetrust', status: 'failed', errorCount: 1 }),
      expect.objectContaining({
        tenantId: 'hotel_industry',
        status: 'succeeded',
        escrowsChecked: 1,
        escrowsNotSynced: 0,
      }),
    ])
  })

  it('records one run per tenant, even when stale detection fails after the sync', async () => {
    ;(reconciliationService.syncEscrowsWithIndexer as jest.Mock).mockResolvedValueOnce({
      totalEscrows: 3,
      chunks: 1,
      updated: 1,
      unchanged: 1,
      skipped: 1,
      errors: [],
      transitions: {
        detected: 1,
        applied: 1,
        duplicates: 0,
        failed: 0,
        errors: [],
        failedContractIds: [],
      },
    })
    ;(reconciliationService.detectStaleEscrows as jest.Mock).mockRejectedValueOnce(
      new Error('stale query failed')
    )

    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    } as unknown as Response

    await syncEscrowsHandler({} as Request, res)

    expect(reconciliationService.recordReconciliationRun).toHaveBeenCalledTimes(1)
    expect(reconciliationService.recordReconciliationRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-test',
        status: 'partial',
        escrowsChecked: 3,
        escrowsNotSynced: 1,
        transitionsApplied: 1,
        errorCount: 0,
      })
    )
  })
})
