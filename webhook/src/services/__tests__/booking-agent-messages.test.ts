const mockDbQuery = jest.fn()
const mockWithTransaction = jest.fn()
const mockPostAgentBookingCreatedMessage = jest.fn()

jest.mock('../../db/pool', () => ({
  __esModule: true,
  default: { query: (...args: unknown[]) => mockDbQuery(...args) },
  query: (...args: unknown[]) => mockDbQuery(...args),
  withTransaction: (fn: (client: unknown) => Promise<unknown>) => mockWithTransaction(fn),
}))

jest.mock('../quote', () => ({
  getQuoteForProperty: jest.fn(),
}))

jest.mock('../escrow-deployment.service', () => ({
  deployBookingEscrow: jest.fn(),
  generateFundEscrowXdr: jest.fn(),
}))

jest.mock('../confirmation.service', () => ({
  processHelperSubmission: jest.fn(),
}))

jest.mock('../agent-event-message.service', () => ({
  postAgentBookingCreatedMessage: (...args: unknown[]) =>
    mockPostAgentBookingCreatedMessage(...args),
}))

import { createAgentBooking } from '../booking.service'
import { getQuoteForProperty } from '../quote'
import { deployBookingEscrow, generateFundEscrowXdr } from '../escrow-deployment.service'

const mockedGetQuote = getQuoteForProperty as jest.MockedFunction<typeof getQuoteForProperty>
const mockedDeploy = deployBookingEscrow as jest.MockedFunction<typeof deployBookingEscrow>
const mockedFundXdr = generateFundEscrowXdr as jest.MockedFunction<typeof generateFundEscrowXdr>

const APT_ID = '11111111-1111-4111-8111-111111111111'
const GUEST_ID = 'guest-1'
const WALLET = 'GD5JPEHGGTDTK2N7OMDDCOW3DPO5KSFWACYWNYZNNOXD2UC7LQ4DHXMM'

function mockDirectBookingQueries() {
  mockDbQuery.mockReset()
  // assertBookingEligible: apartment, overlapping hold, overlapping reservation
  mockDbQuery.mockResolvedValueOnce({ rows: [{ is_available: true }] })
  mockDbQuery.mockResolvedValueOnce({ rows: [] })
  mockDbQuery.mockResolvedValueOnce({ rows: [] })
  // resolveUserStellarWallet, resolveOwnerStellarWallet
  mockDbQuery.mockResolvedValueOnce({ rows: [{ wallet_address: WALLET, is_primary: true }] })
  mockDbQuery.mockResolvedValueOnce({ rows: [{ wallet_address: WALLET, is_primary: true }] })
  // finishNewBooking: link escrow to reservation
  mockDbQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] })

  mockWithTransaction.mockReset()
  mockWithTransaction.mockImplementationOnce(async (cb: (client: unknown) => Promise<unknown>) => {
    const client = {
      query: jest.fn(async (sql: string) => {
        const lower = String(sql).toLowerCase()
        if (lower.includes('from safetrust.booking_holds')) return { rows: [] }
        if (lower.includes('select is_available')) return { rows: [{ is_available: true }] }
        if (lower.includes('from safetrust.reservations')) return { rows: [] }
        if (lower.includes('insert into safetrust.reservations')) return { rows: [{ id: 'res-1' }] }
        return { rows: [], rowCount: 1 }
      }),
    }
    return cb(client)
  })
}

function mockBookingDeps() {
  mockedGetQuote.mockResolvedValue({
    apartmentId: APT_ID,
    total: '150.00',
    deposit: '45.00',
    asset: 'USDC',
    ownerId: 'host-1',
  } as never)
  mockedDeploy.mockResolvedValue({
    escrowDbId: 'escrow-1',
    contractId: 'CAATN5DTEST000000000000000000000000000000000000000001',
  })
  mockedFundXdr.mockResolvedValue('AAAA_UNSIGNED')
}

describe('agent booking event messages', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockBookingDeps()
    mockPostAgentBookingCreatedMessage.mockResolvedValue({ conversationId: 'conv-1', messageId: 'msg-1' })
  })

  async function book(createdVia: 'web' | 'agent') {
    mockDirectBookingQueries()
    return createAgentBooking({
      userId: GUEST_ID,
      tenantId: 'safetrust',
      propertyId: APT_ID,
      checkIn: '2027-01-10',
      checkOut: '2027-01-13',
      guests: 2,
      createdVia,
      agentWallet: createdVia === 'agent' ? WALLET : null,
    })
  }

  it('posts one booking message for an agent booking', async () => {
    const result = await book('agent')

    expect(result.reservation_id).toBe('res-1')
    expect(mockPostAgentBookingCreatedMessage).toHaveBeenCalledTimes(1)
    expect(mockPostAgentBookingCreatedMessage).toHaveBeenCalledWith({
      tenantId: 'safetrust',
      apartmentId: APT_ID,
      guestId: GUEST_ID,
      createdVia: 'agent',
      checkIn: '2027-01-10',
      checkOut: '2027-01-13',
      dedupeKey: 'res-1',
    })
  })

  it('posts no message for a web booking', async () => {
    const result = await book('web')

    expect(result.reservation_id).toBe('res-1')
    expect(mockPostAgentBookingCreatedMessage).not.toHaveBeenCalled()
  })

  it('still returns the booking when posting the message fails', async () => {
    mockPostAgentBookingCreatedMessage.mockRejectedValueOnce(new Error('message insert failed'))

    const result = await book('agent')

    expect(result).toMatchObject({
      reservation_id: 'res-1',
      deposit: '45.00',
      asset: 'USDC',
    })
  })
})
