import {
  checkBookingConditions,
  verifyPropertyDetails,
} from '../agent-services.service'
import {
  findPropertyAvailability,
  findPropertyVerification,
} from '../../repositories/property.repository'
import { NotFoundError } from '../../utils/errors'

jest.mock('../../repositories/property.repository', () => ({
  findPropertyAvailability: jest.fn(),
  findPropertyVerification: jest.fn(),
}))

const PROPERTY_ID = '11111111-1111-4111-8111-111111111111'
const FIXED_NOW = () => new Date('2026-12-19T08:40:00.000Z')

describe('agent-services.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('verifyPropertyDetails', () => {
    it('returns provable listing facts, check timestamp, and no private host data', async () => {
      ;(findPropertyVerification as jest.Mock).mockResolvedValueOnce({
        id: PROPERTY_ID,
        listing_active: true,
        host_has_verified_wallet: true,
        open_reports_count: 1,
        max_guests: 4,
        bedrooms: 2,
        updated_at: '2026-12-01T10:00:00.000Z',
      })

      const result = await verifyPropertyDetails(PROPERTY_ID, FIXED_NOW)

      expect(result).toEqual({
        property_id: PROPERTY_ID,
        listing_active: true,
        host_has_verified_wallet: true,
        open_reports_count: 1,
        capacity: 4,
        bedrooms: 2,
        last_updated_at: '2026-12-01T10:00:00.000Z',
        checked_at: '2026-12-19T08:40:00.000Z',
        verification_scope: 'database_records_only',
      })
      expect(JSON.stringify(result)).not.toMatch(/email|phone|physically_inspected/i)
    })

    it('throws NotFoundError when property does not exist', async () => {
      ;(findPropertyVerification as jest.Mock).mockResolvedValueOnce(null)

      await expect(verifyPropertyDetails(PROPERTY_ID, FIXED_NOW)).rejects.toThrow(
        NotFoundError
      )
    })
  })

  describe('checkBookingConditions', () => {
    it('returns availability, pricing, non-refundable fees, hold duration, and unfunded policy', async () => {
      ;(findPropertyAvailability as jest.Mock).mockResolvedValueOnce({
        id: PROPERTY_ID,
        name: 'Bay View',
        description: 'Quiet apartment',
        address: { city: 'San Juan' },
        nightly_price: '30.00',
        warranty_deposit: '45.00',
        bedrooms: 2,
        max_guests: 4,
        available: true,
      })

      const result = await checkBookingConditions(
        {
          propertyId: PROPERTY_ID,
          checkIn: '2099-12-15',
          checkOut: '2099-12-20',
          guests: 2,
        },
        FIXED_NOW
      )

      expect(result).toEqual({
        property_id: PROPERTY_ID,
        available: true,
        nights: 5,
        nightly_price: '30.00',
        total: '150.00',
        deposit: '45.00',
        remaining_balance: '150.00',
        asset: 'USDC',
        fees: {
          hold_fee: '0.01',
          booking_fee: '0.10',
          asset: 'USDC',
          refundable: false,
        },
        hold_duration_seconds: 600,
        unfunded_deposit_policy:
          'If the escrow deposit is not funded before the hold expires, the reservation is automatically cancelled and the dates are released. Hold and booking fees are non-refundable.',
        checked_at: '2026-12-19T08:40:00.000Z',
      })
    })

    it('throws NotFoundError when property does not exist', async () => {
      ;(findPropertyAvailability as jest.Mock).mockResolvedValueOnce(null)

      await expect(
        checkBookingConditions(
          {
            propertyId: PROPERTY_ID,
            checkIn: '2099-12-15',
            checkOut: '2099-12-20',
            guests: 2,
          },
          FIXED_NOW
        )
      ).rejects.toThrow(NotFoundError)
    })
  })
})
