import express from 'express'
import request from 'supertest'

type LimitsRow = {
  max_per_call: string
  session_budget: string
  max_deposit: string
  asset_code: string
  updated_at: Date
}

const stored = new Map<string, LimitsRow>()

// Reconciled accounts keep a safetrust.users.id that differs from the Firebase UID.
const USER_ID_BY_UID: Record<string, string> = {
  'firebase-uid-1': 'user-1',
}

const mockQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
  const lower = sql.toLowerCase().trim()
  if (lower.startsWith('select id from safetrust.users')) {
    const uid = params[0] as string
    const id = USER_ID_BY_UID[uid] ?? uid
    return { rows: [{ id }], rowCount: 1 }
  }
  if (lower.startsWith('insert into safetrust.agent_spending_limits')) {
    const [userId, , maxPerCall, sessionBudget, maxDeposit, assetCode] =
      params as string[]
    const row: LimitsRow = {
      max_per_call: maxPerCall,
      session_budget: sessionBudget,
      max_deposit: maxDeposit,
      asset_code: assetCode,
      updated_at: new Date('2026-12-01T12:00:00.000Z'),
    }
    stored.set(userId, row)
    return { rows: [row], rowCount: 1 }
  }
  if (lower.includes('from safetrust.agent_spending_limits')) {
    const userId = params[0] as string
    const row = stored.get(userId)
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
  }
  throw new Error(`unexpected query: ${sql}`)
})

jest.mock('../../../../db/pool', () => ({
  __esModule: true,
  default: { query: (sql: string, params?: unknown[]) => mockQuery(sql, params) },
  query: (sql: string, params?: unknown[]) => mockQuery(sql, params),
  withTransaction: jest.fn(),
}))

import agentRouter from '../index'
import { errorHandler } from '../../../../middleware/error-handler'
import {
  assertDepositWithinLimit,
  exceedsUsdcLimit,
} from '../../../../services/agent-spending-limits.service'

const USER_CONTEXT = {
  uid: 'user-1',
  tenantId: 'safetrust',
  roles: ['guest'],
  actor: 'user' as const,
}
const AGENT_CONTEXT = {
  uid: 'user-1',
  tenantId: 'safetrust',
  roles: ['guest'],
  actor: 'agent' as const,
}

function app(context: Record<string, unknown> | null) {
  const a = express()
  a.use(express.json())
  a.use((req, _res, next) => {
    if (context) {
      ;(req as any).context = context
    }
    next()
  })
  a.use('/api/v1/agent', agentRouter)
  a.use(errorHandler)
  return a
}

describe('/api/v1/agent/limits', () => {
  beforeEach(() => {
    mockQuery.mockClear()
    stored.clear()
  })

  it('GET returns the platform defaults when the user has no stored row', async () => {
    const res = await request(app(USER_CONTEXT)).get('/api/v1/agent/limits')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      max_per_call: '0.1000000',
      session_budget: '0.1500000',
      max_deposit: '200.0000000',
      currency: 'USDC',
      updated_at: null,
    })
  })

  it('GET serves an agent session too', async () => {
    const res = await request(app(AGENT_CONTEXT)).get('/api/v1/agent/limits')

    expect(res.status).toBe(200)
    expect(res.body.max_per_call).toBe('0.1000000')
  })

  it('GET returns the stored row as decimal strings', async () => {
    stored.set('user-1', {
      max_per_call: '0.005',
      session_budget: '0.10',
      max_deposit: '25',
      asset_code: 'USDC',
      updated_at: new Date('2026-12-01T12:00:00.000Z'),
    })

    const res = await request(app(USER_CONTEXT)).get('/api/v1/agent/limits')

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      max_per_call: '0.0050000',
      session_budget: '0.1000000',
      max_deposit: '25.0000000',
      currency: 'USDC',
      updated_at: '2026-12-01T12:00:00.000Z',
    })
  })

  it('PUT upserts and returns the stored limits for a user session', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.005', session_budget: '0.010', max_deposit: '25.00' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      max_per_call: '0.0050000',
      session_budget: '0.0100000',
      max_deposit: '25.0000000',
      currency: 'USDC',
      updated_at: '2026-12-01T12:00:00.000Z',
    })
    expect(stored.get('user-1')?.max_per_call).toBe('0.005')
  })

  it('PUT is refused for an agent session', async () => {
    const res = await request(app(AGENT_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.005', session_budget: '0.010', max_deposit: '25.00' })

    expect(res.status).toBe(403)
    expect(res.body.error).toMatch(/Agent sessions cannot change spending limits/)
    expect(stored.size).toBe(0)
  })

  it('PUT rejects max_per_call greater than session_budget with the field name', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.20', session_budget: '0.10', max_deposit: '25.00' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty('max_per_call')
  })

  it('PUT rejects an amount with more than 7 decimals', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.12345678', session_budget: '0.20', max_deposit: '25.00' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty('max_per_call')
  })

  it('PUT rejects a non-positive amount', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.005', session_budget: '0.010', max_deposit: '0' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty('max_deposit')
  })

  it('PUT compares max_per_call and session_budget without Number() precision loss', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({
        max_per_call: '10000000000.0000001',
        session_budget: '10000000000.0000000',
        max_deposit: '25.00',
      })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty('max_per_call')
  })

  it('PUT rejects an amount above the NUMERIC(20,7) range with the field name', async () => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.005', session_budget: '0.010', max_deposit: '10000000000000' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty('max_deposit')
  })

  it.each([
    ['max_deposit', { max_per_call: '0.005', session_budget: '0.010', max_deposit: 'abc' }],
    ['max_per_call', { max_per_call: 'abc', session_budget: '0.010', max_deposit: '25.00' }],
  ])('PUT returns 400 for malformed %s instead of throwing', async (field, body) => {
    const res = await request(app(USER_CONTEXT))
      .put('/api/v1/agent/limits')
      .send(body)

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('validation_failed')
    expect(res.body.fields).toHaveProperty(field)
    expect(stored.size).toBe(0)
  })

  it('requires a session', async () => {
    const res = await request(app(null)).get('/api/v1/agent/limits')
    expect(res.status).toBe(401)
  })

  it.each(['max_per_call', 'session_budget', 'max_deposit'] as const)(
    'GET returns a controlled error when stored %s is malformed',
    async (field) => {
      stored.set('user-1', {
        max_per_call: '0.005',
        session_budget: '0.10',
        max_deposit: '25',
        asset_code: 'USDC',
        updated_at: new Date('2026-12-01T12:00:00.000Z'),
        [field]: 'not-a-number',
      })

      const res = await request(app(USER_CONTEXT)).get('/api/v1/agent/limits')

      expect(res.status).toBe(500)
      expect(res.body.success).toBe(false)
      expect(res.body.code).toBe('invalid_spending_limit')
      expect(res.body.error).toBe('Internal server error')
    }
  )

  it.each(['not-a-number', '', '1e3', '-1', '0x10'])(
    'rejects malformed stored limit %p with a controlled error',
    (limit) => {
      let thrown: unknown
      try {
        exceedsUsdcLimit('0.10', limit)
      } catch (error) {
        thrown = error
      }

      expect(thrown).toMatchObject({
        name: 'AppError',
        statusCode: 500,
        code: 'invalid_spending_limit',
      })
      expect(thrown).not.toBeInstanceOf(SyntaxError)
    }
  )

  it('still compares valid decimal strings exactly', () => {
    expect(exceedsUsdcLimit('0.1000001', '0.1000000')).toBe(true)
    expect(exceedsUsdcLimit('0.1000000', '0.1000000')).toBe(false)
    expect(exceedsUsdcLimit(0.1, '0.1000000')).toBe(false)
  })

  it('rejects a malformed stored max_deposit with a controlled error', async () => {
    stored.set('user-1', {
      max_per_call: '0.005',
      session_budget: '0.10',
      max_deposit: 'not-a-number',
      asset_code: 'USDC',
      updated_at: new Date('2026-12-01T12:00:00.000Z'),
    })

    await expect(assertDepositWithinLimit('user-1', 10)).rejects.toMatchObject({
      name: 'AppError',
      statusCode: 500,
      code: 'invalid_spending_limit',
    })
  })

  it('resolves a reconciled Firebase UID to the canonical users.id for GET', async () => {
    stored.set('user-1', {
      max_per_call: '0.005',
      session_budget: '0.10',
      max_deposit: '25',
      asset_code: 'USDC',
      updated_at: new Date('2026-12-01T12:00:00.000Z'),
    })

    const res = await request(
      app({ ...USER_CONTEXT, uid: 'firebase-uid-1' })
    ).get('/api/v1/agent/limits')

    expect(res.status).toBe(200)
    expect(res.body.max_per_call).toBe('0.0050000')
  })

  it('writes limits under the canonical users.id for PUT', async () => {
    const res = await request(app({ ...USER_CONTEXT, uid: 'firebase-uid-1' }))
      .put('/api/v1/agent/limits')
      .send({ max_per_call: '0.005', session_budget: '0.010', max_deposit: '25.00' })

    expect(res.status).toBe(200)
    expect(stored.get('user-1')?.max_per_call).toBe('0.005')
    expect(stored.has('firebase-uid-1')).toBe(false)
  })
})
