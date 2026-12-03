import { findEscrowIdByContractId, upsertInitializedEscrow } from '../escrow.repository'
import { query } from '../../db/pool'
import { TenantMismatchError } from '../../db/tenant'

jest.mock('../../db/pool', () => ({
  query: jest.fn(),
  withTransaction: jest.fn(),
}))

const mockedQuery = query as jest.MockedFunction<typeof query>

function rows<T>(list: T[]) {
  return { rows: list, rowCount: list.length } as never
}

const input = {
  contractId: 'contract-1',
  marker: 'GMARKER',
  approver: 'GAPPROVER',
  releaser: 'GRELEASER',
  resolver: null,
  escrowType: 'single_release',
  assetCode: 'USDC',
  assetIssuer: null,
  amount: 100,
  escrowMetadata: { roles: { approver: 'GAPPROVER' } },
}

describe('escrow.repository (SQL)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('findEscrowIdByContractId', () => {
    it('looks the escrow up by contract and tenant', async () => {
      mockedQuery.mockResolvedValueOnce(rows([{ id: 'escrow-1' }]))

      await expect(findEscrowIdByContractId('contract-1', 'tenant-a')).resolves.toBe('escrow-1')

      const [sql, params] = mockedQuery.mock.calls[0]
      expect(sql).toContain('FROM safetrust.trustless_work_escrows')
      expect(sql).toContain('contract_id = $1')
      expect(sql).toContain('tenant_id = $2')
      expect(params).toEqual(['contract-1', 'tenant-a'])
    })

    it('returns null when the tenant has no such escrow', async () => {
      mockedQuery.mockResolvedValueOnce(rows([]))

      await expect(findEscrowIdByContractId('contract-1', 'tenant-a')).resolves.toBeNull()
    })

    it('rejects an empty tenant before any query', async () => {
      await expect(findEscrowIdByContractId('contract-1', '')).rejects.toBeInstanceOf(
        TenantMismatchError
      )
      expect(mockedQuery).not.toHaveBeenCalled()
    })

    it('uses the provided transaction client', async () => {
      const client = { query: jest.fn().mockResolvedValueOnce({ rows: [{ id: 'escrow-1' }] }) }

      await findEscrowIdByContractId('contract-1', 'tenant-a', client as never)

      expect(client.query).toHaveBeenCalledTimes(1)
      expect(mockedQuery).not.toHaveBeenCalled()
    })
  })

  describe('upsertInitializedEscrow', () => {
    const storedRow = {
      id: 'escrow-1',
      contract_id: 'contract-1',
      status: 'created',
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      tenant_id: 'tenant-a',
      amount: '100.0000000',
      marker: 'GMARKER',
      approver: 'GAPPROVER',
      releaser: 'GRELEASER',
      resolver: null,
      asset_code: 'USDC',
      asset_issuer: null,
      escrow_metadata: { roles: { approver: 'GAPPROVER' } },
    }

    it('inserts a created escrow for the tenant and keeps an existing row on conflict', async () => {
      mockedQuery.mockResolvedValueOnce(rows([storedRow]))

      const result = await upsertInitializedEscrow(input, 'tenant-a')

      const [sql, params] = mockedQuery.mock.calls[0]
      expect(sql).toContain('INSERT INTO safetrust.trustless_work_escrows')
      expect(sql).toContain("'created'")
      expect(sql).toContain('ON CONFLICT (contract_id) DO UPDATE SET contract_id = EXCLUDED.contract_id')
      expect(sql).toContain('RETURNING')
      expect(params).toEqual([
        'contract-1',
        'GMARKER',
        'GAPPROVER',
        'GRELEASER',
        null,
        'single_release',
        'USDC',
        null,
        100,
        'tenant-a',
        JSON.stringify(input.escrowMetadata),
      ])
      expect(result).toEqual({
        id: 'escrow-1',
        contractId: 'contract-1',
        status: 'created',
        createdAt: '2026-01-01T00:00:00.000Z',
        tenantId: 'tenant-a',
        amount: 100,
        marker: 'GMARKER',
        approver: 'GAPPROVER',
        releaser: 'GRELEASER',
        resolver: null,
        assetCode: 'USDC',
        assetIssuer: null,
        escrowMetadata: { roles: { approver: 'GAPPROVER' } },
      })
    })

    it('limits the conflict update to rows of the same tenant', async () => {
      mockedQuery.mockResolvedValueOnce(rows([storedRow]))

      await upsertInitializedEscrow(input, 'tenant-a')

      const sql = mockedQuery.mock.calls[0][0] as string
      expect(sql).toMatch(
        /ON CONFLICT \(contract_id\) DO UPDATE SET contract_id = EXCLUDED\.contract_id\s+WHERE safetrust\.trustless_work_escrows\.tenant_id = EXCLUDED\.tenant_id/
      )
    })

    it('throws TenantMismatchError when the contract belongs to another tenant', async () => {
      // The tenant predicate skips the conflict update, so RETURNING is empty.
      mockedQuery.mockResolvedValueOnce(rows([]))

      await expect(upsertInitializedEscrow(input, 'tenant-a')).rejects.toBeInstanceOf(
        TenantMismatchError
      )
    })

    it('rejects an empty tenant before any query', async () => {
      await expect(upsertInitializedEscrow(input, '')).rejects.toBeInstanceOf(TenantMismatchError)
      expect(mockedQuery).not.toHaveBeenCalled()
    })
  })
})
