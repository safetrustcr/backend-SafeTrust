const mockQuery = jest.fn()

jest.mock('../../db/pool', () => ({
  __esModule: true,
  default: {
    query: (...args: unknown[]) => mockQuery(...args),
  },
  query: (...args: unknown[]) => mockQuery(...args),
}))

const mockSettleX402Payment = jest.fn()

import {
  bindSettlementToReservation,
  findSettledFeeReceipt,
  paymentProofHash,
  settleBookingFee,
  settlementIdempotencyKey,
} from '../x402-settlement.service'
import { setX402Engine } from '../../middleware/x402-payment.middleware'

const HOLD_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_HOLD_ID = '33333333-3333-4333-8333-333333333333'
const RES_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_RES_ID = '55555555-5555-4555-8555-555555555555'
const PROOF = 'x402-signed-proof'
const AMOUNT = 0.1

function settledRow(holdId: string | null, reservationId: string | null = null) {
  return {
    status: 'settled',
    tx_hash: 'settled-tx-hash',
    network: 'stellar:testnet',
    payer_address: 'GPAYER',
    user_id: 'guest-1',
    hold_id: holdId,
    reservation_id: reservationId,
    updated_at: new Date(),
  }
}

describe('x402 settlement service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setX402Engine({
      validateX402Payment: () => JSON.stringify({ is_valid: true }),
      settleX402Payment: (...args: unknown[]) => mockSettleX402Payment(...args),
    })
    mockSettleX402Payment.mockResolvedValue({
      settled: true,
      transaction_hash: 'new-tx-hash',
      network: 'stellar:testnet',
      error: null,
    })
  })

  it('reuses a settled proof on retry for the same booking hold', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(HOLD_ID)] })

    const receipt = await settleBookingFee({
      paymentHeader: PROOF,
      amountUsdc: AMOUNT,
      holdId: HOLD_ID,
    })

    expect(receipt).toEqual({
      idempotencyKey: settlementIdempotencyKey(PROOF, AMOUNT),
      transactionHash: 'settled-tx-hash',
      network: 'stellar:testnet',
      payer: 'GPAYER',
      reused: true,
      reservationId: null,
    })
    expect(mockSettleX402Payment).not.toHaveBeenCalled()
  })

  it('reports the reservation a settled direct-booking proof is bound to', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(null, RES_ID)] })

    const receipt = await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT })

    expect(receipt.reused).toBe(true)
    expect(receipt.reservationId).toBe(RES_ID)
    expect(mockSettleX402Payment).not.toHaveBeenCalled()
  })

  it('rejects a hold-bound proof replayed for a hold-less booking', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(HOLD_ID)] })

    await expect(
      settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT })
    ).rejects.toThrow('Payment proof was already used for a hold')

    expect(mockSettleX402Payment).not.toHaveBeenCalled()
  })

  it('binds a settled proof to only one reservation', async () => {
    const key = settlementIdempotencyKey(PROOF, AMOUNT)

    mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [] })
    await bindSettlementToReservation(key, RES_ID)
    expect(mockQuery.mock.calls[0][0]).toContain("status = 'settled'")
    expect(mockQuery.mock.calls[0][0]).toContain('reservation_id IS NULL')

    // The second binding is refused: the proof already paid for RES_ID.
    mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] })
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(null, RES_ID)] })

    await expect(bindSettlementToReservation(key, OTHER_RES_ID)).rejects.toThrow(
      'Payment proof was already used for a different reservation'
    )
  })

  it('rejects a settled proof reused for a different booking hold', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(HOLD_ID)] })

    await expect(
      settleBookingFee({
        paymentHeader: PROOF,
        amountUsdc: AMOUNT,
        holdId: OTHER_HOLD_ID,
      })
    ).rejects.toThrow('Payment proof was already used for a different hold')

    expect(mockSettleX402Payment).not.toHaveBeenCalled()
  })

  it('never marks a settled receipt as failed', async () => {
    setX402Engine(null)
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('INSERT INTO safetrust.x402_settlements')) {
        return { rowCount: 1, rows: [{ id: 'settlement-1', claim_token: 'claim-1' }] }
      }
      if (String(sql).trimStart().toUpperCase().startsWith('SELECT')) {
        return { rows: [] }
      }
      return { rowCount: 1, rows: [] }
    })

    await expect(
      settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, holdId: HOLD_ID })
    ).rejects.toThrow('x402 settlement processor is unavailable')

    const failedUpdate = mockQuery.mock.calls.find((call) =>
      String(call[0]).includes("SET status = 'failed'")
    )
    expect(failedUpdate).toBeDefined()
    expect(String(failedUpdate?.[0])).toContain("status <> 'settled'")
    // Only the claim that owns the row may record the failure.
    expect(String(failedUpdate?.[0])).toContain('claim_token = $3')
    expect(failedUpdate?.[1]).toEqual([expect.any(String), expect.any(String), 'claim-1'])
  })
  it('keeps the settlement pending when the facilitator reply is lost', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('INSERT INTO safetrust.x402_settlements')) {
        return { rowCount: 1, rows: [{ id: 'settlement-1', claim_token: 'claim-1' }] }
      }
      if (String(sql).trimStart().toUpperCase().startsWith('SELECT')) {
        return { rows: [] }
      }
      return { rowCount: 1, rows: [] }
    })
    // A timeout says nothing about whether the payment reached the chain.
    mockSettleX402Payment.mockRejectedValueOnce(new Error('facilitator request timed out'))

    await expect(
      settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, holdId: HOLD_ID })
    ).rejects.toThrow('x402 settlement failed')

    const writes = mockQuery.mock.calls.map((call) => String(call[0]))
    expect(writes.some((sql) => sql.includes("SET status = 'failed'"))).toBe(false)
    expect(writes.some((sql) => sql.includes("SET status = 'settled'"))).toBe(false)
  })

  it('marks a settlement the facilitator declined as failed', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('INSERT INTO safetrust.x402_settlements')) {
        return { rowCount: 1, rows: [{ id: 'settlement-1', claim_token: 'claim-1' }] }
      }
      if (String(sql).trimStart().toUpperCase().startsWith('SELECT')) {
        return { rows: [] }
      }
      return { rowCount: 1, rows: [] }
    })
    mockSettleX402Payment.mockResolvedValueOnce({ settled: false, error: 'insufficient_funds' })

    await expect(
      settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, holdId: HOLD_ID })
    ).rejects.toThrow('insufficient_funds')

    const failedUpdate = mockQuery.mock.calls.find((call) =>
      String(call[0]).includes("SET status = 'failed'")
    )
    expect(failedUpdate?.[1]).toEqual([expect.any(String), 'insufficient_funds', 'claim-1'])
  })

  it('records the payer and the proof hash with a new settlement', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (String(sql).includes('INSERT INTO safetrust.x402_settlements')) {
        return { rowCount: 1, rows: [{ id: 'settlement-1', claim_token: 'claim-1' }] }
      }
      if (String(sql).trimStart().toUpperCase().startsWith('SELECT')) {
        return { rows: [] }
      }
      return { rowCount: 1, rows: [] }
    })

    await settleBookingFee({
      paymentHeader: PROOF,
      amountUsdc: AMOUNT,
      holdId: HOLD_ID,
      userId: 'guest-1',
    })

    const insert = mockQuery.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO safetrust.x402_settlements')
    )
    expect(String(insert?.[0])).toContain('user_id, proof_hash')
    expect(insert?.[1]).toEqual([
      settlementIdempotencyKey(PROOF, AMOUNT),
      'booking_fee',
      AMOUNT,
      null,
      null,
      HOLD_ID,
      'guest-1',
      paymentProofHash(PROOF),
      null,
    ])
  })

  it('hashes the raw payment header without the amount', () => {
    expect(paymentProofHash(PROOF)).toMatch(/^[0-9a-f]{64}$/)
    expect(paymentProofHash(PROOF)).not.toBe(settlementIdempotencyKey(PROOF, AMOUNT))
  })

  describe('attribution to the user the fee was paid for (#941)', () => {
    /** Fresh proof: no existing row, insert succeeds, settlement confirms. */
    function freshProof() {
      mockQuery.mockImplementation(async (sql: string) => {
        if (String(sql).includes('INSERT INTO safetrust.x402_settlements')) {
          return { rowCount: 1, rows: [{ id: 's1', claim_token: 'claim-1' }] }
        }
        if (String(sql).trimStart().toUpperCase().startsWith('SELECT')) return { rows: [] }
        return { rowCount: 1, rows: [] }
      })
    }
    const insertCall = () =>
      mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO safetrust.x402_settlements'))!

    it('saves the user and tenant on a hold fee', async () => {
      freshProof()

      await settleBookingFee({
        paymentHeader: PROOF, amountUsdc: 0.01, purpose: 'hold_fee', holdId: HOLD_ID,
        userId: 'guest-1', tenantId: 'safetrust',
      })

      const [sql, params] = insertCall()
      expect(String(sql)).toContain('user_id, proof_hash, tenant_id')
      expect(params).toEqual([
        expect.any(String), 'hold_fee', 0.01, null, null, HOLD_ID, 'guest-1',
        expect.any(String), 'safetrust',
      ])
    })

    it('saves the user and tenant on a booking fee', async () => {
      freshProof()

      await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, userId: 'guest-1', tenantId: 'safetrust' })

      const [, params] = insertCall()
      expect(params).toEqual([
        expect.any(String), 'booking_fee', AMOUNT, null, null, null, 'guest-1',
        expect.any(String), 'safetrust',
      ])
    })

    it('stores a public paid call with user_id NULL', async () => {
      freshProof()

      await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT })

      const [, params] = insertCall()
      // user (index 6) and tenant (index 8) stay NULL on a public paid route.
      expect([params[6], params[8]]).toEqual([null, null])
    })

    it('looks the user up so an unknown uid never fails a verified payment', async () => {
      freshProof()

      await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, userId: 'ghost', tenantId: 'safetrust' })

      // The stored user is the users row for the session uid, or NULL when there is
      // none, instead of a foreign-key error after the payment was already verified.
      expect(String(insertCall()[0])).toContain('(SELECT id FROM safetrust.users WHERE id = $7)')
    })

    function takeover() {
      mockQuery.mockImplementation(async (sql: string) => {
        const text = String(sql)
        if (text.trimStart().toUpperCase().startsWith('SELECT')) {
          return { rows: [{ status: 'failed', hold_id: null, reservation_id: null, tx_hash: null, updated_at: new Date() }] }
        }
        if (text.includes("SET status = 'pending'")) return { rowCount: 1, rows: [{ claim_token: 'claim-2' }] }
        return { rowCount: 1, rows: [] }
      })
      return () => mockQuery.mock.calls.find((c) => String(c[0]).includes("SET status = 'pending'"))!
    }

    it('fills the user when a retry takes over an unattributed row, without reassigning one that has a user', async () => {
      const claimCall = takeover()

      await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, userId: 'guest-1', tenantId: 'safetrust' })

      const [sql, params] = claimCall()
      expect(String(sql)).toContain('user_id = COALESCE(')
      expect(String(sql)).toContain('WHERE id = $4)')
      expect([params[3], params[5]]).toEqual(['guest-1', 'safetrust'])
    })

    it('moves the tenant with the user, so a claimed row never pairs one session\'s user with another\'s tenant', async () => {
      const claimCall = takeover()

      await settleBookingFee({ paymentHeader: PROOF, amountUsdc: AMOUNT, userId: 'guest-b', tenantId: 'tenant-b' })

      // Tenant is taken from the claiming session only while the row has no user.
      expect(String(claimCall()[0])).toContain(
        'tenant_id = CASE WHEN user_id IS NULL THEN COALESCE($6, tenant_id) ELSE tenant_id END'
      )
    })

    it('a replay reuses the same row and writes nothing', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [settledRow(HOLD_ID)] })

      const receipt = await settleBookingFee({
        paymentHeader: PROOF, amountUsdc: AMOUNT, holdId: HOLD_ID, userId: 'guest-1', tenantId: 'safetrust',
      })

      expect(receipt.reused).toBe(true)
      expect(mockQuery).toHaveBeenCalledTimes(1)
      expect(String(mockQuery.mock.calls[0][0]).trimStart().toUpperCase()).toMatch(/^SELECT/)
    })

    it('links the reservation to the fee after the booking is created', async () => {
      mockQuery.mockResolvedValue({ rowCount: 1, rows: [] })

      await bindSettlementToReservation('key-1', RES_ID)

      const [sql, params] = mockQuery.mock.calls[0]
      expect(String(sql)).toContain('SET reservation_id = $2')
      expect(params).toEqual(['key-1', RES_ID])
    })
  })
})

describe('findSettledFeeReceipt', () => {
  beforeEach(() => mockQuery.mockReset())

  it('returns the stored receipt to the user who paid', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [settledRow(HOLD_ID)] })
    await expect(findSettledFeeReceipt(PROOF, AMOUNT, 'guest-1')).resolves.toMatchObject({
      transactionHash: 'settled-tx-hash', network: 'stellar:testnet', payer: 'GPAYER', reused: true,
    })
  })

  it.each([
    ['another user', settledRow(HOLD_ID), 'guest-2'],
    ['an unattributed settlement', { ...settledRow(HOLD_ID), user_id: null }, 'guest-1'],
    ['a pending settlement', { ...settledRow(HOLD_ID), status: 'pending' }, 'guest-1'],
    ['an unknown proof', undefined, 'guest-1'],
  ])('returns nothing for %s', async (_name, row, userId) => {
    mockQuery.mockResolvedValueOnce({ rows: row ? [row] : [] })
    await expect(findSettledFeeReceipt(PROOF, AMOUNT, userId)).resolves.toBeUndefined()
  })
})

describe('settlementIdempotencyKey', () => {
  // Literal keys of payments settled before sub-cent support. If these change,
  // a retry of a settled payment is no longer recognised as already paid.
  it.each([
    [0.01, '6acb9f0c6d360d81267471ea77b284c2c2b68b292629a1b11f6877f71401769b'],
    [0.10, 'cbc65d6db67eec00bb2e49748763bcf0ce6c8b52b4d0733470b2631777437932'],
  ])('keeps the existing key for %p USDC', (amount, key) => {
    expect(settlementIdempotencyKey('x402-signed-proof', amount)).toBe(key)
  })

  it('gives every sub-cent amount its own key', () => {
    const amounts = [0.0000001, 0.001, 0.005, 0.01, 0.10]
    const keys = amounts.map((amount) => settlementIdempotencyKey(PROOF, amount))
    expect(new Set(keys).size).toBe(amounts.length)
  })
})
