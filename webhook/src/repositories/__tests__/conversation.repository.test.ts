import { PoolClient } from 'pg'
import {
  findApartmentMessagingParties,
  insertConversationMessage,
  upsertConversation,
} from '../conversation.repository'

function makeClient(rows: unknown[]): { client: PoolClient; query: jest.Mock } {
  const query = jest.fn().mockResolvedValue({ rows })
  return { client: { query } as unknown as PoolClient, query }
}

describe('conversation.repository', () => {
  describe('findApartmentMessagingParties', () => {
    it('reads the apartment name and owner for the conversation host', async () => {
      const { client, query } = makeClient([{ name: 'Villa Arenal Vista', owner_id: 'host-1' }])

      await expect(findApartmentMessagingParties(client, 'apt-1')).resolves.toEqual({
        name: 'Villa Arenal Vista',
        owner_id: 'host-1',
      })

      const [sql, params] = query.mock.calls[0]
      expect(sql).toMatch(/FROM safetrust\.apartments/)
      expect(sql).toMatch(/deleted_at IS NULL/)
      expect(params).toEqual(['apt-1'])
    })
  })

  describe('upsertConversation', () => {
    it('creates idempotently on the unique conversation constraint', async () => {
      const { client, query } = makeClient([{ id: 'conv-1', status: 'active' }])

      await expect(upsertConversation(client, {
        apartmentId: 'apt-1',
        hostId: 'host-1',
        guestId: 'guest-1',
        tenantId: 'safetrust',
      })).resolves.toEqual({ id: 'conv-1', status: 'active' })

      const [sql, params] = query.mock.calls[0]
      expect(sql).toMatch(/INSERT INTO safetrust\.conversations/)
      expect(sql).toMatch(/ON CONFLICT ON CONSTRAINT unique_conversation/)
      expect(sql).toMatch(/RETURNING id, status/)
      expect(sql).toMatch(/DO UPDATE SET status = safetrust\.conversations\.status/)
      expect(params).toEqual(['apt-1', 'host-1', 'guest-1', 'safetrust'])
    })

    it('returns the stored status so blocked conversations can be skipped', async () => {
      const { client } = makeClient([{ id: 'conv-1', status: 'blocked' }])

      await expect(upsertConversation(client, {
        apartmentId: 'apt-1',
        hostId: 'host-1',
        guestId: 'guest-1',
      })).resolves.toEqual({ id: 'conv-1', status: 'blocked' })
    })

    it('defaults the tenant to safetrust', async () => {
      const { client, query } = makeClient([{ id: 'conv-1', status: 'active' }])

      await upsertConversation(client, {
        apartmentId: 'apt-1',
        hostId: 'host-1',
        guestId: 'guest-1',
      })

      expect(query.mock.calls[0][1][3]).toBe('safetrust')
    })
  })

  describe('insertConversationMessage', () => {
    it('inserts the automated message and returns the stored row', async () => {
      const row = {
        id: 'msg-1',
        conversation_id: 'conv-1',
        body: 'Your assistant held Villa',
        is_automated: true,
        event_type: 'agent_hold_placed',
        created_at: '2026-12-19T00:00:00Z',
      }
      const { client, query } = makeClient([row])

      const result = await insertConversationMessage(client, {
        conversationId: 'conv-1',
        senderId: 'guest-1',
        body: 'Your assistant held Villa',
        isAutomated: true,
        eventType: 'agent_hold_placed',
        tenantId: 'safetrust',
      })

      expect(result).toEqual(row)
      const [sql, params] = query.mock.calls[0]
      expect(sql).toMatch(/INSERT INTO safetrust\.messages/)
      expect(sql).toMatch(/is_automated, event_type, tenant_id, dedupe_key/)
      expect(sql).toMatch(/ON CONFLICT \(conversation_id, event_type, dedupe_key\)/)
      expect(params).toEqual([
        'conv-1',
        'guest-1',
        'Your assistant held Villa',
        true,
        'agent_hold_placed',
        'safetrust',
        null,
      ])
    })

    it('returns null when the dedupe key conflicts with an existing message', async () => {
      const { client, query } = makeClient([])

      const result = await insertConversationMessage(client, {
        conversationId: 'conv-1',
        senderId: 'guest-1',
        body: 'Your assistant held Villa',
        isAutomated: true,
        eventType: 'agent_hold_placed',
        dedupeKey: 'res-1',
      })

      expect(result).toBeNull()
      expect(query.mock.calls[0][1][6]).toBe('res-1')
    })
  })
})
