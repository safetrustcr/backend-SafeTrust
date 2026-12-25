import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import db from '../../../../db/pool'
import router from '../index'
import {
  decodeAgentActivityCursor,
} from '../../../../services/agent-activity.service'
import type { AgentActivityPayment } from '../../../../services/agent-activity.service'
import { errorHandler } from '../../../../middleware/error-handler'

jest.mock('../../../../db/pool', () => ({
  __esModule: true,
  default: { query: jest.fn() },
}))

const query = db.query as jest.Mock

const emptyResult = {
  wallet_address: null,
  budget_spent: '0.0000000',
  budget_limit: '0.1500000',
  payments: [],
  has_more: false,
  approvals: [],
}

const app = express()
  .use((req: Request, _res: Response, next: NextFunction) => {
    req.context = {
      uid: 'activity-user',
      tenantId: 'activity-tenant',
      roles: ['guest'],
      actor: req.get('x-test-actor') === 'agent' ? 'agent' : 'user',
    }
    next()
  })
  .use(router)
  .use(errorHandler)

describe('GET /activity', () => {
  beforeEach(() => {
    query.mockReset()
    query.mockResolvedValue({ rows: [emptyResult] })
  })

  it('returns an empty activity for a user and scopes the single query by user and tenant', async () => {
    const response = await request(app).get('/activity')

    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      wallet: null,
      budget: {
        spent: '0.0000000',
        limit: '0.1500000',
        currency: 'USDC',
        window: 'last_session',
      },
      payments: [],
      approvals: [],
      next_cursor: null,
    })
    expect(query).toHaveBeenCalledTimes(1)
    const [sql, values] = query.mock.calls[0]
    expect(values.slice(0, 2)).toEqual(['activity-user', 'activity-tenant'])
    expect(sql).toContain('s.user_id = $1 AND s.tenant_id = $2')
    expect(sql).toContain('m.user_id = $1 AND m.tenant_id = $2')
  })

  it('rejects an agent session without querying activity data', async () => {
    const response = await request(app)
      .get('/activity')
      .set('x-test-actor', 'agent')

    expect(response.status).toBe(403)
    expect(query).not.toHaveBeenCalled()
  })

  it('returns a stable cursor and uses it to fetch the next page', async () => {
    const payment: AgentActivityPayment = {
      id: '00000000-0000-4000-8000-000000000001',
      kind: 'booking_fee',
      protocol: 'x402',
      amount: '0.1000000',
      status: 'settled',
      tx_hash: 'transaction-hash',
      apartment_name: 'Villa Arenal Vista',
      reservation_id: '00000000-0000-4000-8000-000000000002',
      created_at: '2026-12-20T12:00:00.000Z',
    }
    query
      .mockResolvedValueOnce({
        rows: [{ ...emptyResult, payments: [payment], has_more: true }],
      })
      .mockResolvedValueOnce({ rows: [emptyResult] })

    const firstPage = await request(app).get('/activity?limit=1')
    expect(firstPage.status).toBe(200)
    expect(firstPage.body.payments).toEqual([payment])
    expect(firstPage.body.next_cursor).toEqual(expect.any(String))

    const decoded = decodeAgentActivityCursor(firstPage.body.next_cursor)
    expect(decoded).toEqual({
      createdAt: payment.created_at,
      id: payment.id,
      protocol: payment.protocol,
    })

    const nextPage = await request(app)
      .get('/activity')
      .query({ limit: 1, cursor: firstPage.body.next_cursor })
    expect(nextPage.status).toBe(200)
    expect(query).toHaveBeenCalledTimes(2)
    expect(query.mock.calls[1][1].slice(3, 6)).toEqual([
      payment.created_at,
      payment.id,
      payment.protocol,
    ])
  })

  it('excludes failed payments from session spending in the SQL aggregate', async () => {
    query.mockResolvedValue({
      rows: [{ ...emptyResult, budget_spent: '0.0000000' }],
    })

    const response = await request(app).get('/activity')

    expect(response.status).toBe(200)
    expect(response.body.budget.spent).toBe('0.0000000')
    expect(query.mock.calls[0][0]).toContain("WHERE p.status <> 'failed'")
  })

  it('rejects malformed pagination and status filters', async () => {
    const badCursor = await request(app).get('/activity?cursor=not-a-cursor')
    const badStatus = await request(app).get('/activity?status=unknown')

    expect(badCursor.status).toBe(400)
    expect(badStatus.status).toBe(400)
    expect(query).not.toHaveBeenCalled()
  })
})
