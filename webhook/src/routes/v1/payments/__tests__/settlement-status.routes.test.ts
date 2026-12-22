import express from 'express'
import request from 'supertest'

type SettlementRow = {
  proof_hash: string
  user_id: string
  purpose: string
  status: 'pending' | 'settled' | 'failed'
  amount_usdc: string
  network: string | null
  tx_hash: string | null
  hold_id: string | null
  reservation_id: string | null
  updated_at: Date
}

const mockRows: SettlementRow[] = []
const mockQuery = jest.fn(async (sql: string, params: unknown[] = []) => {
  const lower = sql.toLowerCase()
  if (lower.includes('from safetrust.x402_settlements') && lower.includes('proof_hash = $1')) {
    // Mirrors the WHERE clause: the hash and the owner must both match.
    const rows = mockRows.filter(
      (row) => row.proof_hash === params[0] && row.user_id === params[1]
    )
    return { rows, rowCount: rows.length }
  }
  throw new Error(`unexpected query: ${sql}`)
})

jest.mock('../../../../db/pool', () => ({
  __esModule: true,
  default: { query: (sql: string, params?: unknown[]) => mockQuery(sql, params) },
  query: (sql: string, params?: unknown[]) => mockQuery(sql, params),
  withTransaction: jest.fn(),
}))

import paymentsRouter from '../index'
import { errorHandler } from '../../../../middleware/error-handler'
import { paymentProofHash } from '../../../../services/x402-settlement.service'

const ALICE_PROOF = paymentProofHash('x402 alice-proof')
const BOB_PROOF = paymentProofHash('x402 bob-proof')

function app(uid: string | null) {
  const a = express()
  a.use(express.json())
  a.use((req, res, next) => {
    if (!uid) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    ;(req as any).context = { uid, tenantId: 'safetrust', roles: ['guest'] }
    next()
  })
  a.use('/api/v1/payments', paymentsRouter)
  a.use(errorHandler)
  return a
}

describe('GET /api/v1/payments/settlements/:proof_hash', () => {
  beforeEach(() => {
    mockQuery.mockClear()
    mockRows.length = 0
    mockRows.push(
      {
        proof_hash: ALICE_PROOF,
        user_id: 'alice',
        purpose: 'hold_fee',
        status: 'settled',
        amount_usdc: '0.0100000',
        network: 'stellar:testnet',
        tx_hash: 'a'.repeat(64),
        hold_id: '11111111-1111-4111-8111-111111111111',
        reservation_id: null,
        updated_at: new Date('2026-12-01T10:00:00.000Z'),
      },
      {
        proof_hash: BOB_PROOF,
        user_id: 'bob',
        purpose: 'booking_fee',
        status: 'failed',
        amount_usdc: '0.1000000',
        network: 'stellar:testnet',
        tx_hash: null,
        hold_id: null,
        reservation_id: null,
        updated_at: new Date('2026-12-01T11:00:00.000Z'),
      }
    )
  })

  it('returns the caller’s own settlement status', async () => {
    const res = await request(app('alice')).get(`/api/v1/payments/settlements/${ALICE_PROOF}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      proof_hash: ALICE_PROOF,
      purpose: 'hold_fee',
      status: 'settled',
      amount_usdc: '0.0100000',
      network: 'stellar:testnet',
      tx_hash: 'a'.repeat(64),
      hold_id: '11111111-1111-4111-8111-111111111111',
      reservation_id: null,
      updated_at: '2026-12-01T10:00:00.000Z',
    })
    expect(mockQuery).toHaveBeenCalledWith(expect.any(String), [ALICE_PROOF, 'alice'])
  })

  it('accepts an upper-case hash and looks it up lower-cased', async () => {
    const res = await request(app('alice')).get(
      `/api/v1/payments/settlements/${ALICE_PROOF.toUpperCase()}`
    )
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('settled')
  })

  it('answers 404 for another user’s settlement, exactly like an unknown hash', async () => {
    const other = await request(app('alice')).get(`/api/v1/payments/settlements/${BOB_PROOF}`)
    const unknown = await request(app('alice')).get(
      `/api/v1/payments/settlements/${'f'.repeat(64)}`
    )

    expect(other.status).toBe(404)
    expect(unknown.status).toBe(404)
    expect(other.body).toEqual(unknown.body)
    expect(JSON.stringify(other.body)).not.toContain('failed')
  })

  it('rejects a malformed proof hash with 400', async () => {
    const res = await request(app('alice')).get('/api/v1/payments/settlements/not-a-hash')
    expect(res.status).toBe(400)
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it('requires a session', async () => {
    const res = await request(app(null)).get(`/api/v1/payments/settlements/${ALICE_PROOF}`)
    expect(res.status).toBe(401)
  })
})
