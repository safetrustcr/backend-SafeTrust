import { createReservation } from '../reservation.repository'
import { pool, hotelPool, query } from '../../db/pool'

// Runs against the migrated test database (bin/test stack), e.g.
//   RESERVATION_DB_TEST=true POSTGRES_HOST=localhost POSTGRES_PORT=5434 \
//   POSTGRES_SAFETRUST_DB=safetrust POSTGRES_PASSWORD=… \
//   TEST_APARTMENT_ID=… TEST_GUEST_ID=… npx jest reservation.repository.integration
const runIntegrationTest = process.env.RESERVATION_DB_TEST === 'true' ? it : it.skip

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} is required when RESERVATION_DB_TEST=true`)
  }
  return value
}

describe('reservation.repository PostgreSQL integration', () => {
  afterAll(async () => {
    await pool.end()
    await hotelPool.end()
  })

  runIntegrationTest('inserts a reservation and returns the created record shape', async () => {
    const apartmentId = requiredEnv('TEST_APARTMENT_ID')
    const guestId = requiredEnv('TEST_GUEST_ID')
    const checkInDate = new Date(Date.now() + 5 * 365 * 24 * 60 * 60 * 1000)
    const checkOutDate = new Date(checkInDate)
    checkOutDate.setUTCHours(checkOutDate.getUTCHours() + 1)
    let reservationId: string | undefined
    try {
      const reservation = await createReservation({
        tenantId: 'safetrust',
        apartmentId,
        guestId,
        checkInDate: checkInDate.toISOString(),
        checkOutDate: checkOutDate.toISOString(),
        totalAmount: 1,
        assetCode: 'USDC',
      })

      reservationId = reservation?.id

      expect(reservation).not.toBeNull()
      if (!reservation) {
        throw new Error('Expected reservation to be created')
      }

      expect(reservation).toMatchObject({
        id: expect.any(String),
        apartment_id: apartmentId,
        guest_id: guestId,
        status: 'pending',
        total_amount: 1,
        asset_code: 'USDC',
        escrow_id: null,
        tenant_id: 'safetrust',
      })
      expect(Date.parse(reservation.check_in_date)).toBe(checkInDate.getTime())
      expect(Date.parse(reservation.check_out_date)).toBe(checkOutDate.getTime())
      expect(typeof reservation.created_at).toBe('string')
    } finally {
      if (reservationId) {
        await query('DELETE FROM safetrust.reservations WHERE id = $1', [reservationId])
      }
    }
  })
})
