import { query } from '../../db/pool'
import {
  findPropertyAvailability,
  findPropertyVerification,
  searchProperties,
} from '../property.repository'

jest.mock('../../db/pool', () => ({ query: jest.fn() }))

describe('property.repository', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('reuses search_apartments and computes reservation/hold availability before pagination', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({
      rows: [{ id: 'property-1', available: false }, { id: 'property-2', available: true }],
    })

    const result = await searchProperties({
      location: 'San Juan',
      minBedrooms: 2,
      minPrice: '20.00',
      maxPrice: '100.00',
      maxTotalPrice: '500.00',
      propertyType: ['house', 'cottage'],
      petFriendly: true,
      guests: 4,
      checkIn: '2099-12-15',
      checkOut: '2099-12-20',
      limit: 1,
      offset: 1,
    })

    expect(result).toEqual({
      rows: [{ id: 'property-1', available: false }],
      hasMore: true,
    })
    const [sql, params] = (query as jest.Mock).mock.calls[0]
    expect(sql).toContain('safetrust.search_apartments')
    expect(sql).toContain('a.bedrooms >= $5')
    expect(sql).toContain('property_type')
    expect(sql).toContain('$9::text[]')
    expect(sql).toContain('$10::numeric')
    expect(sql).toContain('$13::numeric')
    expect(sql).toContain('$14::boolean')
    expect(sql).toContain('($7::date - $6::date)::integer')
    expect(sql).toContain("r.status <> 'cancelled'")
    expect(sql).toContain("h.status IN ('pending_payment', 'active')")
    expect(params).toEqual([
      null,
      'San Juan',
      '100.00',
      4,
      2,
      '2099-12-15',
      '2099-12-20',
      3,
      ['house', 'cottage'],
      '500.00',
      2,
      1,
      '20.00',
      true,
    ])
  })

  it('checks a single property against reservation overlaps, live holds and guest capacity', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({ rows: [{ id: 'property-1', available: false }] })

    await findPropertyAvailability({
      id: 'property-1',
      checkIn: '2099-12-15',
      checkOut: '2099-12-20',
      guests: 4,
    })

    const [sql, params] = (query as jest.Mock).mock.calls[0]
    expect(sql).toContain("r.status <> 'cancelled'")
    expect(sql).toContain("h.status IN ('pending_payment', 'active')")
    expect(sql).toContain('a.max_guests IS NULL OR a.max_guests >= $4')
    expect(params).toEqual(['property-1', '2099-12-15', '2099-12-20', 4])
  })

  it('requires ownership_verified_at proof when checking host verified wallet', async () => {
    ;(query as jest.Mock).mockResolvedValueOnce({
      rows: [{ id: 'property-1', host_has_verified_wallet: true }],
    })

    await findPropertyVerification('property-1')

    const [sql, params] = (query as jest.Mock).mock.calls[0]
    expect(sql).toContain('uw.ownership_verified_at IS NOT NULL')
    expect(params).toEqual(['property-1'])
  })
})
