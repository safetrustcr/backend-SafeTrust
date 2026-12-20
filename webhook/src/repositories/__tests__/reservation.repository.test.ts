import {
  createReservation,
  linkEscrowToReservation,
  mirrorReservationStatus,
  mirrorReservationStatusInTransaction,
} from '../reservation.repository'
import { query } from '../../db/pool'
import { TenantMismatchError } from '../../db/tenant'
import { PoolClient } from 'pg'

jest.mock('../../db/pool', () => ({
  query: jest.fn(),
}))

const mockedQuery = query as jest.MockedFunction<typeof query>

function rows<T>(list: T[], rowCount = list.length) {
  return { rows: list, rowCount } as never
}

const input = {
  tenantId: 'safetrust',
  apartmentId: 'apt-1',
  guestId: 'guest-1',
  checkInDate: '2026-09-01',
  checkOutDate: '2026-09-05',
  totalAmount: 500,
  assetCode: 'USDC',
}

describe('reservation.repository', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('createReservation', () => {
    it('inserts a pending reservation for the tenant and maps the result', async () => {
      mockedQuery.mockResolvedValueOnce(
        rows([
          {
            id: 'res-1',
            apartment_id: 'apt-1',
            guest_id: 'guest-1',
            status: 'pending',
            check_in_date: new Date('2026-09-01T00:00:00.000Z'),
            check_out_date: new Date('2026-09-05T00:00:00.000Z'),
            total_amount: '500.0000000',
            asset_code: 'USDC',
            escrow_id: null,
            created_at: new Date('2026-08-24T00:00:00.000Z'),
            tenant_id: 'safetrust',
          },
        ])
      )

      const result = await createReservation(input)

      const [sql, params] = mockedQuery.mock.calls[0]
      expect(sql).toContain('INSERT INTO safetrust.reservations')
      expect(sql).toContain("'pending'")
      expect(sql).not.toContain("'safetrust'")
      expect(params).toEqual(['safetrust', 'apt-1', 'guest-1', '2026-09-01', '2026-09-05', 500, 'USDC'])
      expect(result).toEqual({
        id: 'res-1',
        apartment_id: 'apt-1',
        guest_id: 'guest-1',
        status: 'pending',
        check_in_date: '2026-09-01T00:00:00.000Z',
        check_out_date: '2026-09-05T00:00:00.000Z',
        total_amount: 500,
        asset_code: 'USDC',
        escrow_id: null,
        created_at: '2026-08-24T00:00:00.000Z',
        tenant_id: 'safetrust',
      })
    })

    it('returns null when no row is returned', async () => {
      mockedQuery.mockResolvedValueOnce(rows([]))

      await expect(createReservation(input)).resolves.toBeNull()
    })

    it('rejects an unknown status returned by the database', async () => {
      mockedQuery.mockResolvedValueOnce(
        rows([
          {
            id: 'res-1',
            apartment_id: 'apt-1',
            guest_id: 'guest-1',
            status: 'teleported',
            check_in_date: '2026-09-01',
            check_out_date: '2026-09-05',
            total_amount: '500',
            asset_code: 'USDC',
            escrow_id: null,
            created_at: null,
            tenant_id: 'safetrust',
          },
        ])
      )

      await expect(createReservation(input)).rejects.toThrow('Invalid reservation status')
    })

    it('rejects an empty tenant before any query', async () => {
      await expect(createReservation({ ...input, tenantId: '' })).rejects.toBeInstanceOf(
        TenantMismatchError
      )
      expect(mockedQuery).not.toHaveBeenCalled()
    })
  })

  describe('linkEscrowToReservation', () => {
    it('links the reservation with a tenant-scoped update on the pool', async () => {
      mockedQuery.mockResolvedValueOnce(rows([], 1))

      await linkEscrowToReservation('res-1', 'escrow-1', 'safetrust')

      expect(mockedQuery).toHaveBeenCalledTimes(1)
      const [sql, params] = mockedQuery.mock.calls[0]
      expect(sql).toContain('UPDATE safetrust.reservations')
      expect(sql).toContain('tenant_id = $3')
      expect(sql).toContain("status = 'pending'")
      expect(params).toEqual(['escrow-1', 'res-1', 'safetrust'])
    })

    it('treats a retry of the same link as a no-op', async () => {
      mockedQuery
        .mockResolvedValueOnce(rows([], 0))
        .mockResolvedValueOnce(rows([{ id: 'res-1', escrow_id: 'escrow-1' }]))

      await expect(linkEscrowToReservation('res-1', 'escrow-1', 'safetrust')).resolves.toBeUndefined()
    })

    it('throws when no reservation in the tenant matches', async () => {
      mockedQuery.mockResolvedValueOnce(rows([], 0)).mockResolvedValueOnce(rows([]))

      await expect(
        linkEscrowToReservation('res-other-tenant', 'escrow-1', 'safetrust')
      ).rejects.toThrow('Reservation res-other-tenant was not linked')
    })

    it('rejects an empty tenant before any query', async () => {
      await expect(linkEscrowToReservation('res-1', 'escrow-1', '')).rejects.toBeInstanceOf(
        TenantMismatchError
      )
      expect(mockedQuery).not.toHaveBeenCalled()
    })

    it('uses the provided transaction client instead of the pool', async () => {
      const client = { query: jest.fn().mockResolvedValueOnce({ rowCount: 1 }) }

      await linkEscrowToReservation('res-1', 'escrow-1', 'safetrust', client)

      expect(client.query).toHaveBeenCalledTimes(1)
      expect(mockedQuery).not.toHaveBeenCalled()
    })
  })

  describe('mirrorReservationStatus', () => {
    it('mirrors the status with a tenant-scoped update on the pool', async () => {
      mockedQuery.mockResolvedValueOnce(rows([], 1))

      await mirrorReservationStatus('escrow-1', 'funded', 'safetrust')

      expect(mockedQuery).toHaveBeenCalledTimes(1)
      const [sql, params] = mockedQuery.mock.calls[0]
      expect(sql).toContain('UPDATE safetrust.reservations')
      expect(sql).toContain('tenant_id = $3')
      expect(params).toEqual(['funded', 'escrow-1', 'safetrust'])
    })

    it('uses the provided transaction client instead of the pool', async () => {
      const mockClient = {
        query: jest.fn().mockResolvedValueOnce({ rowCount: 1 }),
      }

      await mirrorReservationStatus('escrow-1', 'funded', 'safetrust', mockClient)

      expect(mockClient.query).toHaveBeenCalledTimes(1)
      expect(mockClient.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE safetrust.reservations'),
        ['funded', 'escrow-1', 'safetrust']
      )
      expect(mockedQuery).not.toHaveBeenCalled()
    })
  })

  describe('mirrorReservationStatusInTransaction', () => {
    it('binds the tenant as a query parameter instead of a literal', async () => {
      const client = { query: jest.fn().mockResolvedValue({ rows: [] }) }

      await mirrorReservationStatusInTransaction(
        client as unknown as PoolClient,
        'escrow-1',
        'funded',
        'safetrust'
      )

      const [sql, params] = client.query.mock.calls[0]
      expect(sql).toContain('tenant_id = $3')
      expect(sql).not.toContain("'safetrust'")
      expect(params).toEqual(['funded', 'escrow-1', 'safetrust'])
    })
  })
})
