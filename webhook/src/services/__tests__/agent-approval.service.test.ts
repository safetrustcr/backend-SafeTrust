/**
 * Unit tests for the agent-approval service internals (issue #943).
 *
 * The route tests in src/routes/v1/agent/approvals/__tests__ cover the happy
 * path against a faked database. These pin down the pieces that are easy to
 * get subtly wrong and expensive to debug in production: amount formatting,
 * the one-shot claim, the release on a failed submit, and the expiry sweep.
 */
const mockQuery = jest.fn()

jest.mock('../../db/pool', () => ({
  __esModule: true,
  default: { query: (...args: [string, unknown[]?]) => mockQuery(...args) },
  query: (sql: string, params?: unknown[]) => mockQuery(sql, params),
  withTransaction: jest.fn(),
}))

import {
  APPROVAL_TTL_MS,
  expireApprovalRequests,
  formatApprovalAmount,
  formatApprovalLocation,
  shouldReleaseApprovalClaim,
  claimApprovalForSubmit,
  releaseApprovalClaim,
  toApprovalView,
  type ApprovalDetailRow,
} from '../agent-approval.service'

function row(overrides: Partial<ApprovalDetailRow> = {}): ApprovalDetailRow {
  return {
    id: 'approval-1',
    tenant_id: 'safetrust',
    user_id: 'guest-alice',
    reservation_id: 'reservation-1',
    agent_wallet: 'GAGENTWALLET',
    deposit_amount: '45.0000000',
    remaining_amount: '105.0000000',
    total_amount: '150.0000000',
    asset_code: 'USDC',
    status: 'pending',
    expires_at: new Date('2026-12-23T10:30:00Z'),
    decided_at: null,
    created_at: new Date('2026-12-23T10:15:00Z'),
    updated_at: new Date('2026-12-23T10:15:00Z'),
    apartment_id: 'apartment-1',
    apartment_name: 'Villa Arenal Vista',
    apartment_address: { city: 'La Fortuna', region: 'Alajuela', country: 'CR' },
    image_url: null,
    check_in_date: new Date('2027-01-10T15:00:00Z'),
    check_out_date: new Date('2027-01-13T11:00:00Z'),
    ...overrides,
  }
}

beforeEach(() => {
  mockQuery.mockReset()
})

describe('formatApprovalAmount', () => {
  it('always renders 7 decimal places, as the contract expects', () => {
    expect(formatApprovalAmount('45')).toBe('45.0000000')
    expect(formatApprovalAmount('45.5')).toBe('45.5000000')
    expect(formatApprovalAmount(150)).toBe('150.0000000')
    // Digit-exact, not float-rounded: the contract settles these units, so the
    // guest never sees one amount and signs another.
    expect(formatApprovalAmount('0.1234567891')).toBe('0.1234567')
    expect(formatApprovalAmount('9007199254740993.0000001')).toBe('9007199254740993.0000001')
  })

  it('never renders NaN or a negative zero for a missing amount', () => {
    expect(formatApprovalAmount(null)).toBe('0.0000000')
    expect(formatApprovalAmount(undefined)).toBe('0.0000000')
    expect(formatApprovalAmount('')).toBe('0.0000000')
    expect(formatApprovalAmount('not-a-number')).toBe('0.0000000')
  })
})

describe('formatApprovalLocation', () => {
  it('joins the parts of a JSONB address', () => {
    expect(formatApprovalLocation({ city: 'La Fortuna', region: 'Alajuela' })).toBe(
      'La Fortuna, Alajuela'
    )
  })

  it('tolerates the shapes the column actually holds', () => {
    expect(formatApprovalLocation(null)).toBeNull()
    expect(formatApprovalLocation('La Fortuna')).toBe('La Fortuna')
    expect(formatApprovalLocation({})).toBeNull()
    expect(formatApprovalLocation({ city: 'La Fortuna', country: 'CR' })).toBe(
      'La Fortuna, CR'
    )
  })

  it('prefers a preformatted location, and falls back when it is empty', () => {
    expect(
      formatApprovalLocation({
        location: 'La Fortuna, Alajuela',
        city: 'La Fortuna',
        region: 'Alajuela',
      })
    ).toBe('La Fortuna, Alajuela')
    expect(formatApprovalLocation({ location: '   ', city: 'La Fortuna' })).toBe('La Fortuna')
  })
})

describe('toApprovalView', () => {
  it('exposes decimal strings and drops the tenant internals', () => {
    const view = toApprovalView(row())

    expect(view).toMatchObject({
      id: 'approval-1',
      status: 'pending',
      reservation_id: 'reservation-1',
      deposit: '45.0000000',
      remaining: '105.0000000',
      total: '150.0000000',
      currency: 'USDC',
    })
    expect(view).not.toHaveProperty('tenant_id')
    expect(view).not.toHaveProperty('agent_wallet')
  })

  it('recomputes nothing: the amounts are the snapshot taken at creation', () => {
    const view = toApprovalView(row({ deposit_amount: '45.0000000', total_amount: '999.0000000' }))
    expect(view.deposit).toBe('45.0000000')
    expect(view.total).toBe('999.0000000')
    expect(view.remaining).toBe('105.0000000')
  })
})

describe('approvalUrl', () => {
  const original = process.env.SAFETRUST_APP_URL

  afterEach(() => {
    if (original === undefined) delete process.env.SAFETRUST_APP_URL
    else process.env.SAFETRUST_APP_URL = original
  })

  it('links the guest to the configured approvals page', () => {
    process.env.SAFETRUST_APP_URL = 'https://app.safetrust.example/'
    expect(toApprovalView(row()).approval_url).toBe(
      'https://app.safetrust.example/approvals/approval-1'
    )
  })

  it('advertises no link rather than a guessed one when unconfigured', () => {
    delete process.env.SAFETRUST_APP_URL
    expect(toApprovalView(row())).not.toHaveProperty('approval_url')
  })
})

describe('claimApprovalForSubmit', () => {
  it('claims an approved, unexpired request with a single conditional update', async () => {
    // The claim hands the approved amount back so /submit can bind the XDR to
    // it, so the projection has to carry `deposit_amount::text AS amount`.
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'approval-1', amount: '45.0000000' }],
      rowCount: 1,
    })

    const result = await claimApprovalForSubmit({
      reservationId: 'reservation-1',
      tenantId: 'safetrust',
    })

    expect(result).toEqual({ approvalId: 'approval-1', amount: '45.0000000' })
    const [sql] = mockQuery.mock.calls[0]
    expect(sql).toMatch(/SET status = 'used'/)
    expect(sql).toMatch(/status = 'approved'/)
    expect(sql).toMatch(/expires_at > NOW\(\)/)
    expect(sql).toMatch(/RETURNING id, deposit_amount::text AS amount/)
    expect(mockQuery.mock.calls[0][1]).toEqual(['reservation-1', 'safetrust'])
  })

  it('refuses with 403 approval_required when nothing is approved', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'approval-9', status: 'pending' }], rowCount: 1 })

    const error = await claimApprovalForSubmit({
      reservationId: 'reservation-1',
      tenantId: 'safetrust',
    }).catch((e) => e)

    expect(error.statusCode).toBe(403)
    expect(error.code).toBe('approval_required')
    expect(error.details).toEqual({ approval_id: 'approval-9', approval_status: 'pending' })
    // The message has to tell the guest's next step, because the model reads it.
    expect(error.message).toMatch(/approval/i)
  })

  it('expires a lapsed request before it reports the refusal status', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ id: 'approval-1', status: 'expired' }], rowCount: 1 })

    const error = await claimApprovalForSubmit({
      reservationId: 'reservation-1',
      tenantId: 'safetrust',
    }).catch((e) => e)

    // The spending block is unchanged: no claim, still a 403.
    expect(error.statusCode).toBe(403)
    expect(error.code).toBe('approval_required')
    // A lapsed row would otherwise be reported as still pending.
    const [expireSql, expireParams] = mockQuery.mock.calls[1]
    expect(expireSql).toMatch(/SET status = 'expired'/)
    expect(expireParams).toEqual(['safetrust'])
    expect(error.details).toEqual({ approval_id: 'approval-1', approval_status: 'expired' })
  })

  it('says nothing about a request that does not exist', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })

    const error = await claimApprovalForSubmit({
      reservationId: 'reservation-1',
      tenantId: 'safetrust',
    }).catch((e) => e)

    expect(error.statusCode).toBe(403)
    expect(error.details).toEqual({ approval_status: 'none' })
  })

  it('reports a used request as used, so the agent does not retry the same one', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [{ id: 'approval-1', status: 'used' }], rowCount: 1 })

    const error = await claimApprovalForSubmit({
      reservationId: 'reservation-1',
      tenantId: 'safetrust',
    }).catch((e) => e)

    expect(error.details.approval_status).toBe('used')
  })
})

describe('shouldReleaseApprovalClaim', () => {
  it('gives the approval back only when the submission definitively failed', () => {
    expect(shouldReleaseApprovalClaim('xdr_issued')).toBe(true)
    expect(shouldReleaseApprovalClaim('dead_letter')).toBe(true)
  })

  it('keeps the claim while the submission is in flight or still retrying', () => {
    // Releasing here would let a second /submit fund the same deposit twice.
    expect(shouldReleaseApprovalClaim('pending_confirmation')).toBe(false)
    expect(shouldReleaseApprovalClaim('ledger_confirmed')).toBe(false)
    expect(shouldReleaseApprovalClaim(undefined)).toBe(false)
  })
})

describe('releaseApprovalClaim', () => {
  it('puts a spent-but-unused approval back inside its window', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'approval-1' }], rowCount: 1 })

    await releaseApprovalClaim('approval-1')

    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toMatch(/SET status = 'approved'/)
    expect(sql).toMatch(/status = 'used'/)
    expect(sql).toMatch(/expires_at > NOW\(\)/)
    expect(params).toEqual(['approval-1'])
  })

  it('never throws when there is nothing to release', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await expect(releaseApprovalClaim('approval-1')).resolves.toBeUndefined()
  })

  it('swallows a database error: the submit failure is the error worth raising', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'))

    await expect(releaseApprovalClaim('approval-1')).resolves.toBeUndefined()
  })
})

describe('expireApprovalRequests', () => {
  it('expires only pending and approved rows past their deadline', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 3 })

    const count = await expireApprovalRequests({ tenantId: 'safetrust' })

    expect(count).toBe(3)
    const [sql, params] = mockQuery.mock.calls[0]
    expect(sql).toMatch(/SET status = 'expired'/)
    expect(sql).toMatch(/status IN \('pending', 'approved'\)/)
    expect(sql).toMatch(/expires_at <= NOW\(\)/)
    expect(params).toEqual(['safetrust'])
  })

  it('does not touch decided or spent rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

    await expireApprovalRequests({ tenantId: 'safetrust', userId: 'guest-alice' })

    const [sql] = mockQuery.mock.calls[0]
    expect(sql).not.toMatch(/SET status = 'expired'.*'declined'/s)
    expect(sql).toMatch(/user_id = \$1/)
  })

  it('keeps the TTL at 15 minutes', () => {
    expect(APPROVAL_TTL_MS).toBe(15 * 60 * 1000)
  })
})
