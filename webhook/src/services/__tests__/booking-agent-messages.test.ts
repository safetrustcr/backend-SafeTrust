const mockDbQuery = jest.fn()
const mockWithTransaction = jest.fn()
const mockPostAgentBookingCreatedMessage = jest.fn()
const mockAssertDepositWithinLimit = jest.fn()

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

jest.mock('../agent-spending-limits.service', () => ({
  assertDepositWithinLimit: (...args: unknown[]) =>
    mockAssertDepositWithinLimit(...args),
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

/** Parameters of the last reservation insert. */
let insertedReservation: unknown[] = []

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
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        const lower = String(sql).toLowerCase()
        if (lower.includes('from safetrust.booking_holds')) return { rows: [] }
        if (lower.includes('select is_available')) return { rows: [{ is_available: true }] }
        if (lower.includes('from safetrust.reservations')) return { rows: [] }
        if (lower.includes('insert into safetrust.reservations')) {
          insertedReservation = params
          return { rows: [{ id: 'res-1' }] }
        }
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
    mockAssertDepositWithinLimit.mockResolvedValue(undefined)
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

  it.each([
    ['agent', 'agent', WALLET],
    ['web', 'web', null],
  ] as const)('stores who made a direct %s booking', async (createdVia, origin, wallet) => {
    await book(createdVia)
    expect(insertedReservation.slice(-2)).toEqual([origin, wallet])
  })

  it('posts one booking message for an agent booking', async () => {
    const result = await book('agent')

    expect(result.reservation_id).toBe('res-1')
    expect(mockAssertDepositWithinLimit).toHaveBeenCalledWith(GUEST_ID, '45.00')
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
    expect(mockAssertDepositWithinLimit).not.toHaveBeenCalled()
    expect(mockPostAgentBookingCreatedMessage).not.toHaveBeenCalled()
  })

  it('enforces max_deposit before deploying escrow for an agent direct booking', async () => {
    mockAssertDepositWithinLimit.mockRejectedValueOnce(new Error('deposit limit exceeded'))

    await expect(book('agent')).rejects.toThrow('deposit limit exceeded')

    expect(mockedDeploy).not.toHaveBeenCalled()
    expect(mockedFundXdr).not.toHaveBeenCalled()
    expect(mockWithTransaction).not.toHaveBeenCalled()
  })

  it('enforces max_deposit before converting an agent hold', async () => {
    mockDbQuery.mockReset()
    mockDbQuery.mockResolvedValueOnce({
      rows: [
        {
          id: 'hold-1',
          tenant_id: 'safetrust',
          apartment_id: APT_ID,
          user_id: GUEST_ID,
          check_in: new Date('2027-01-10T00:00:00Z'),
          check_out: new Date('2027-01-13T00:00:00Z'),
          guests: 2,
          status: 'active',
          expires_at: new Date(Date.now() + 600000),
          is_expired: false,
          created_via: 'agent',
        },
      ],
    })
    mockAssertDepositWithinLimit.mockRejectedValueOnce(new Error('deposit limit exceeded'))
    const chargeBookingFee = jest.fn()

    await expect(
      createAgentBooking({
        userId: GUEST_ID,
        tenantId: 'safetrust',
        holdId: 'hold-1',
        createdVia: 'agent',
        agentWallet: WALLET,
        chargeBookingFee,
      })
    ).rejects.toThrow('deposit limit exceeded')

    expect(mockAssertDepositWithinLimit).toHaveBeenCalledWith(GUEST_ID, '45.00')
    expect(chargeBookingFee).not.toHaveBeenCalled()
    expect(mockWithTransaction).not.toHaveBeenCalled()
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
