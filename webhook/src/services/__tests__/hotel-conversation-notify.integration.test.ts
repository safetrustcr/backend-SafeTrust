import { hotelPool, pool } from '../../db/pool'
import { resolveHotelEscrowParties } from '../hotel-conversation-notify'

// Runs the real query against a migrated and seeded database, which a mocked
// query cannot check. Needs HOTEL_DB_TEST=true and the POSTGRES_* variables.
const describeWithDb = process.env.HOTEL_DB_TEST === 'true' ? describe : describe.skip

describeWithDb('resolveHotelEscrowParties (database)', () => {
  afterAll(async () => {
    await hotelPool.end()
    await pool.end()
  })

  it('finds the booking, host and guest of a seeded hotel escrow', async () => {
    const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/)

    const parties = await resolveHotelEscrowParties('contract-1')

    expect(parties).toEqual({ reservationId: uuid, hostId: uuid, guestId: uuid, escrowId: uuid })
    expect(parties?.hostId).not.toBe(parties?.guestId)
  })

  it('returns null for a contract that is not a hotel escrow', async () => {
    await expect(resolveHotelEscrowParties('not-a-hotel-contract')).resolves.toBeNull()
  })
})
