import { query } from '../../db/pool'
import { createApartmentRecord, listApartments } from '../apartment.repository'

jest.mock('../../db/pool', () => ({ query: jest.fn() }))

describe('listApartments repository', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(query as jest.Mock)
      .mockResolvedValueOnce({ rows: [{ total: '1' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'apartment-1' }] })
  })

  it('builds parameterized filters and appends pagination after filter values', async () => {
    await expect(listApartments({
      location: 'Beach',
      minPrice: 500,
      maxPrice: 1500,
      bedrooms: 2,
      petFriendly: true,
      category: '  LUXURY  ',
      limit: 5,
      offset: 5,
      sort: 'price_asc',
    })).resolves.toEqual({ total: 1, rows: [{ id: 'apartment-1' }] })

    const [countSql, countParams] = (query as jest.Mock).mock.calls[0]
    const [listSql, listParams] = (query as jest.Mock).mock.calls[1]
    expect(countSql).toContain('a.category = $6')
    expect(countParams).toEqual(['%Beach%', 500, 1500, 2, true, 'luxury'])
    expect(listSql).toContain('ORDER BY a.price ASC')
    expect(listSql).toContain('LIMIT $7 OFFSET $8')
    expect(listParams).toEqual(['%Beach%', 500, 1500, 2, true, 'luxury', 5, 5])
  })
})

describe('createApartmentRecord repository', () => {
  it('stores the deposit separately from the nightly price', async () => {
    ;(query as jest.Mock).mockReset().mockResolvedValueOnce({ rows: [{ id: 'apartment-1' }] })
    await createApartmentRecord({
      ownerId: 'owner-1', name: 'Loft', description: '', price: 35, warrantyDeposit: 400,
      address: '{}', rooms: 1, petFriendly: false,
    })
    expect((query as jest.Mock).mock.calls[0][1]).toEqual(['owner-1', 'Loft', '', 35, 400, '{}', 1, false])
  })
})
