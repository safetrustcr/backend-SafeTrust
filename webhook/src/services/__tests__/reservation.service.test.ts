import { createReservation, TenantMismatchError } from '../reservation.service'
import { query } from '../../db/pool'

jest.mock('../../db/pool', () => ({
  query: jest.fn(),
}))

const mockedQuery = query as jest.MockedFunction<typeof query>
const noRows = { rows: [], rowCount: 0 } as never

function input(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'safetrust',
    guestId: 'guest-123',
    apartmentId: 'apt-1',
    checkInDate: '2026-09-01',
    checkOutDate: '2026-09-05',
    totalAmount: 500,
    assetCode: 'USDC',
    ...overrides,
  }
}

describe('reservation.service createReservation', () => {
  const originalLogLevel = process.env.LOG_LEVEL

  beforeEach(() => {
    process.env.LOG_LEVEL = 'info'
    jest.clearAllMocks()
    process.env.LOG_LEVEL = 'info'
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (originalLogLevel === undefined) delete process.env.LOG_LEVEL
    else process.env.LOG_LEVEL = originalLogLevel
  })

  it('writes the session tenant into the insert', async () => {
    mockedQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'res-1',
          apartment_id: 'apt-1',
          guest_id: 'guest-123',
          status: 'pending',
          check_in_date: '2026-09-01',
          check_out_date: '2026-09-05',
          total_amount: '500',
          asset_code: 'USDC',
          escrow_id: null,
          created_at: null,
          tenant_id: 'tenant-a',
        },
      ],
      rowCount: 1,
    } as never)

    const result = await createReservation(input({ tenantId: 'tenant-a' }))

    expect(result).toEqual(
      expect.objectContaining({
        id: 'res-1',
        apartment_id: 'apt-1',
        tenant_id: 'tenant-a',
      })
    )
    const [sql, params] = mockedQuery.mock.calls[0]
    expect(sql).toContain('INSERT INTO safetrust.reservations')
    expect(sql).toContain("'pending'")
    // The session tenant is the first parameter; the guest the third.
    expect(params?.[0]).toBe('tenant-a')
    expect(params?.[2]).toBe('guest-123')
  })

  it('accepts a client tenant that matches the session tenant', async () => {
    mockedQuery.mockResolvedValueOnce(noRows)

    await createReservation(input({ requestedTenantId: 'safetrust' }))

    expect(mockedQuery).toHaveBeenCalledTimes(1)
  })

  it('rejects a mismatched tenant at the service layer without writing', async () => {
    await expect(
      createReservation(input({ tenantId: 'safetrust', requestedTenantId: 'hotel_industry' }))
    ).rejects.toBeInstanceOf(TenantMismatchError)

    expect(mockedQuery).not.toHaveBeenCalled()
  })

  it('rejects a missing session tenant without writing', async () => {
    await expect(createReservation(input({ tenantId: '' }))).rejects.toBeInstanceOf(
      TenantMismatchError
    )

    expect(mockedQuery).not.toHaveBeenCalled()
  })

  it('logs total_amount as a non-billable quote', async () => {
    mockedQuery.mockResolvedValueOnce(noRows)

    await createReservation(input())

    const log = JSON.parse((console.log as jest.Mock).mock.calls[0][0])
    expect(log).toMatchObject({
      event: 'reservation.quote.recorded',
      amount: 500,
      assetCode: 'USDC',
      billable: false,
    })
  })
})
