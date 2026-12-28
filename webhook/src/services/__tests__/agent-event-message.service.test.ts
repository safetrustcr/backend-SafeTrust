import {
  postAgentBookingCreatedMessage,
  postAgentDepositApprovedMessage,
  postAgentDepositDeclinedMessage,
  postAgentEventMessage,
  postAgentHoldPlacedMessage,
} from '../agent-event-message.service'
import {
  findApartmentMessagingParties,
  insertConversationMessage,
  upsertConversation,
} from '../../repositories/conversation.repository'
import { withTransaction } from '../../db/pool'
import { logger } from '../../middleware/logger'

const mockClient = { query: jest.fn() }

jest.mock('../../db/pool', () => ({
  withTransaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(mockClient)),
}))

jest.mock('../../repositories/conversation.repository', () => ({
  findApartmentMessagingParties: jest.fn(),
  upsertConversation: jest.fn(),
  insertConversationMessage: jest.fn(),
}))

const mockedWithTransaction = withTransaction as jest.MockedFunction<typeof withTransaction>
const mockedFindApartment = findApartmentMessagingParties as jest.MockedFunction<
  typeof findApartmentMessagingParties
>
const mockedUpsert = upsertConversation as jest.MockedFunction<typeof upsertConversation>
const mockedInsert = insertConversationMessage as jest.MockedFunction<
  typeof insertConversationMessage
>

const base = {
  tenantId: 'safetrust',
  apartmentId: 'apt-1',
  guestId: 'guest-1',
  createdVia: 'agent' as const,
}

describe('agent-event-message.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedFindApartment.mockResolvedValue({ name: 'Villa Arenal Vista', owner_id: 'host-1' })
    mockedUpsert.mockResolvedValue({ id: 'conv-1', status: 'active' })
    mockedInsert.mockImplementation(async (_client, input) => ({
      id: 'msg-1',
      conversation_id: input.conversationId,
      body: input.body,
      is_automated: input.isAutomated,
      event_type: input.eventType,
      created_at: '2026-12-19T00:00:00Z',
    }))
  })

  it.each([
    {
      name: 'hold placed',
      post: () =>
        postAgentHoldPlacedMessage({ ...base, expiresAt: '2026-12-19T14:45:00.000Z' }),
      eventType: 'agent_hold_placed',
      body: 'Your assistant held Villa Arenal Vista until 2026-12-19T14:45:00.000Z.',
    },
    {
      name: 'booking created',
      post: () =>
        postAgentBookingCreatedMessage({ ...base, checkIn: '2027-01-10', checkOut: '2027-01-13' }),
      eventType: 'agent_booking_created',
      body: 'Your assistant booked Villa Arenal Vista for 2027-01-10 to 2027-01-13. The deposit is waiting for your approval.',
    },
    {
      name: 'deposit approved',
      post: () => postAgentDepositApprovedMessage({ ...base, amount: '45.00' }),
      eventType: 'agent_deposit_approved',
      body: 'Deposit of 45.00 USDC approved. It is now in escrow.',
    },
    {
      name: 'deposit declined',
      post: () => postAgentDepositDeclinedMessage(base),
      eventType: 'agent_deposit_declined',
      body: 'You declined the deposit. The booking was not completed.',
    },
  ])('$name creates one automated message with the right event_type', async ({ post, eventType, body }) => {
    const result = await post()

    expect(result).toEqual({ conversationId: 'conv-1', messageId: 'msg-1' })
    expect(mockedWithTransaction).toHaveBeenCalledTimes(1)
    expect(mockedFindApartment).toHaveBeenCalledWith(mockClient, 'apt-1')
    expect(mockedUpsert).toHaveBeenCalledWith(mockClient, {
      apartmentId: 'apt-1',
      hostId: 'host-1',
      guestId: 'guest-1',
      tenantId: 'safetrust',
    })
    expect(mockedInsert).toHaveBeenCalledTimes(1)
    expect(mockedInsert).toHaveBeenCalledWith(mockClient, {
      conversationId: 'conv-1',
      senderId: 'guest-1',
      body,
      isAutomated: true,
      eventType,
      tenantId: 'safetrust',
    })
  })

  it('posts nothing for web actions', async () => {
    const result = await postAgentEventMessage({
      ...base,
      createdVia: 'web',
      eventType: 'agent_hold_placed',
      expiresAt: '2026-12-19T14:45:00.000Z',
    })

    expect(result).toBeNull()
    expect(mockedWithTransaction).not.toHaveBeenCalled()
    expect(mockedUpsert).not.toHaveBeenCalled()
    expect(mockedInsert).not.toHaveBeenCalled()
  })

  it('skips insertion into a blocked conversation', async () => {
    mockedUpsert.mockResolvedValueOnce({ id: 'conv-1', status: 'blocked' })

    await expect(
      postAgentHoldPlacedMessage({ ...base, expiresAt: '2026-12-19T14:45:00.000Z' })
    ).resolves.toBeNull()

    expect(mockedInsert).not.toHaveBeenCalled()
  })

  it('skips insertion into an archived conversation', async () => {
    mockedUpsert.mockResolvedValueOnce({ id: 'conv-1', status: 'archived' })

    await expect(
      postAgentBookingCreatedMessage({ ...base, checkIn: '2027-01-10', checkOut: '2027-01-13' })
    ).resolves.toBeNull()

    expect(mockedInsert).not.toHaveBeenCalled()
  })

  it('resolves null when the dedupe key already inserted the message', async () => {
    mockedInsert.mockResolvedValueOnce(null)

    await expect(
      postAgentBookingCreatedMessage({
        ...base,
        checkIn: '2027-01-10',
        checkOut: '2027-01-13',
        dedupeKey: 'res-1',
      })
    ).resolves.toBeNull()

    expect(mockedInsert).toHaveBeenCalledWith(
      mockClient,
      expect.objectContaining({ dedupeKey: 'res-1' })
    )
  })

  it('logs a message failure and resolves null so the action is not broken', async () => {
    const logSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined)
    mockedInsert.mockRejectedValueOnce(new Error('check constraint violated'))

    await expect(
      postAgentHoldPlacedMessage({ ...base, expiresAt: '2026-12-19T14:45:00.000Z' })
    ).resolves.toBeNull()

    expect(logSpy).toHaveBeenCalledWith(
      'agent_event_message.failed',
      expect.objectContaining({
        eventType: 'agent_hold_placed',
        apartmentId: 'apt-1',
        guestId: 'guest-1',
      })
    )
    logSpy.mockRestore()
  })

  it('writes hold, booking and approval messages to the same conversation', async () => {
    await postAgentHoldPlacedMessage({ ...base, expiresAt: '2026-12-19T14:45:00.000Z' })
    await postAgentBookingCreatedMessage({ ...base, checkIn: '2027-01-10', checkOut: '2027-01-13' })
    await postAgentDepositApprovedMessage({ ...base, amount: '45' })

    expect(mockedUpsert).toHaveBeenCalledTimes(3)
    for (const call of mockedUpsert.mock.calls) {
      expect(call[1]).toEqual({
        apartmentId: 'apt-1',
        hostId: 'host-1',
        guestId: 'guest-1',
        tenantId: 'safetrust',
      })
    }
    expect(mockedInsert.mock.calls.map((call) => call[1].eventType)).toEqual([
      'agent_hold_placed',
      'agent_booking_created',
      'agent_deposit_approved',
    ])
    expect(mockedInsert.mock.calls.map((call) => call[1].conversationId)).toEqual([
      'conv-1',
      'conv-1',
      'conv-1',
    ])
  })
})
